import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import {
  MAX_BUNDLE_JSON_DEPTH,
  MAX_EXPORT_INNER_DEPTH,
  createExportRedactionBase,
  hasPemKeyLeak,
} from '../src/cli/trace-redaction.js';
import {
  MAX_EVENTS_SCAN_BYTES,
  MAX_EXPORTED_EVENTS_PER_TRACE,
  TRACE_BUNDLE_FORMAT,
  TRACE_BUNDLE_SCHEMA_VERSION,
  TRACE_SESSION_BLOCKED_ERROR,
  TraceRedactionLeakError,
  computeBundleEnvelopeSha256,
  computeTracesSha256,
  parseTraceCommandArgs,
  runTraceCommand,
  type TraceBundleV1,
  type TraceCommandRunOptions,
} from '../src/cli/trace-command.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-trace-cli-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureRun(
  args: readonly string[],
  opts?: Omit<TraceCommandRunOptions, 'stdout' | 'stderr'>,
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return runTraceCommand(args, {
    ...opts,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  }).then(code => ({ code, stdout, stderr }));
}

function writeRawTrace(
  root: string,
  day: string,
  folder: string,
  meta: Record<string, unknown>,
  events: Array<Record<string, unknown>> = [],
  extras?: { summary?: Record<string, unknown>; origin?: Record<string, unknown> },
): string {
  const traceDir = join(root, day, folder);
  mkdirSync(traceDir, { recursive: true });
  writeFileSync(join(traceDir, 'meta.json'), JSON.stringify({ schemaVersion: 1, ...meta }, null, 2));
  if (events.length > 0) {
    writeFileSync(join(traceDir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  }
  if (extras?.summary) {
    writeFileSync(join(traceDir, 'summary.json'), JSON.stringify(extras.summary, null, 2));
  }
  if (extras?.origin) {
    writeFileSync(join(traceDir, 'origin.json'), JSON.stringify(extras.origin, null, 2));
  }
  return traceDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parseTraceCommandArgs', () => {
  it('parses help forms and defaults redact to true on export', () => {
    expect(parseTraceCommandArgs([])).toEqual({ action: 'help' });
    expect(parseTraceCommandArgs(['--help'])).toEqual({ action: 'help' });
    expect(parseTraceCommandArgs(['export', '--help'])).toEqual({ action: 'help' });
    expect(parseTraceCommandArgs(['export', '--dir', '/a', '--out', '/b.json'])).toMatchObject({
      action: 'export',
      dir: '/a',
      out: '/b.json',
      mode: 'all',
      contributor: 'anonymous',
      redact: true,
      keepNames: false,
      json: false,
    });
    expect(parseTraceCommandArgs([
      'export', '--dir=/a', '--out=/b.tar.gz', '--mode=general', '--since', '2026-12-01T00:00:00Z',
      '--contributor', 'alice', '--no-redact', '--keep-names', '--json',
    ])).toMatchObject({
      action: 'export',
      mode: 'general',
      contributor: 'alice',
      redact: false,
      keepNames: true,
      json: true,
    });
    expect(parseTraceCommandArgs(['export', '--dir', '/a', '--out', '/b.json', '--mode', 'unknown', '--data-dir', '/d'])).toMatchObject({
      action: 'export',
      mode: 'unknown',
      dataDir: '/d',
    });
    expect(parseTraceCommandArgs(['stats', '--dir', '/a', '--data-dir', '/d'])).toMatchObject({
      action: 'stats',
      dataDir: '/d',
    });
  });

  it('rejects missing required flags, invalid mode/since and unknown arguments', () => {
    expect(() => parseTraceCommandArgs(['export', '--dir', '/a'])).toThrow('--out');
    expect(() => parseTraceCommandArgs(['import', '--dir', '/hub'])).toThrow('--in');
    expect(() => parseTraceCommandArgs(['stats'])).toThrow('--dir');
    expect(() => parseTraceCommandArgs(['export', '--dir', '/a', '--out', '/b', '--mode', 'bogus'])).toThrow('--mode');
    expect(() => parseTraceCommandArgs(['export', '--dir', '/a', '--out', '/b', '--since', 'not-a-date'])).toThrow('--since');
    expect(() => parseTraceCommandArgs(['stats', '--dir', '/a', '--verify'])).toThrow('--verify');
    expect(() => parseTraceCommandArgs(['import', '--in', '/a', '--dir', '/hub', '--data-dir', '/d'])).toThrow('--data-dir');
    expect(() => parseTraceCommandArgs(['unknown'])).toThrow('unknown trace subcommand');
  });
});

describe('session and sandbox guard', () => {
  it('blocks export and import with exit code 2 inside a managed session while allowing stats and help', async () => {
    const dir = makeTempDir();
    const resExport = await captureRun(['export', '--dir', dir, '--out', join(dir, 'out.json'), '--json'], { isBlockedInSession: true });
    expect(resExport.code).toBe(2);
    expect(JSON.parse(resExport.stdout[0]!)).toEqual({ ok: false, error: TRACE_SESSION_BLOCKED_ERROR });

    const resImport = await captureRun(['import', '--in', join(dir, 'in.json'), '--dir', join(dir, 'hub')], { isBlockedInSession: true });
    expect(resImport.code).toBe(2);
    expect(resImport.stderr[0]).toContain(TRACE_SESSION_BLOCKED_ERROR);

    const resHelp = await captureRun(['export', '--help'], { isBlockedInSession: true });
    expect(resHelp.code).toBe(0);

    const resStats = await captureRun(['stats', '--dir', dir, '--json'], { isBlockedInSession: true });
    expect(resStats.code).toBe(0);
    expect(JSON.parse(resStats.stdout[0]!).totalTraces).toBe(0);
  });
});

describe('export redaction, filtering, metrics and bounds', () => {
  it('scrubs secrets, pseudonymizes Feishu IDs with per-export salt, strips paths/names and keeps metrics accurate', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const out1 = join(root, 'b1.json');
    const out2 = join(root, 'b2.json');
    const outRaw = join(root, 'raw.json');
    const outNames = join(root, 'names.json');

    writeRawTrace(
      traceDir,
      '2026-12-12',
      '20261212-100000-ZhangSan-RealName-sess1111',
      {
        sessionId: 'sess-1111-2222',
        larkAppId: 'cli_a1b2c3d4e5f6',
        cliId: 'codex',
        chatId: 'oc_998877665544',
        chatType: 'group',
        chatName: '核心告警-张三群',
        traceMode: 'general',
        rootMessageId: 'om_root123456789',
        scope: 'thread',
        workingDir: '/Users/zhangsan/secret-repo',
        transcriptPath: '/Users/zhangsan/.codex/sessions/2026/rollout.jsonl',
        createdAt: '2026-12-12T10:00:00.000Z',
        updatedAt: '2026-12-12T10:05:00.000Z',
        closedAt: '2026-12-12T10:05:00.000Z',
        status: 'closed',
        turnCount: 2,
        recordedTurnIds: [JSON.stringify(['om_root123456789', 1])],
        loadedSkills: [{ name: 'incident-triage', path: '/Users/zhangsan/.agents/skills/incident-triage/SKILL.md', sha256: 'a'.repeat(64) }],
        artifactCursor: { path: '/Users/zhangsan/.codex/rollout.jsonl', offset: 10 },
        messageCursor: { transcript: '["codex","s1","/Users/zhangsan/.codex/rollout.jsonl"]', offset: 2 },
      },
      [
        {
          type: 'turn',
          at: '2026-12-12T10:01:00.000Z',
          turnId: 'om_turn111111',
          status: 'success',
          senderOpenId: 'ou_alice1234567',
          toolFiles: [{ seq: 1, toolName: 'bash', file: 'tools/t-001.json', truncated: false }],
          bytedcliFilesCount: 1,
          usage: { inputTokens: 120, outputTokens: 45 },
          apiKey: 'should-be-redacted-value',
          note: 'Mention ou_alice1234567 union on_union9876543 thread omt_thread7777 app cli_a1b2c3d4e5f6 chat oc_998877665544 sk-testsecret1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345 Cookie: sid=secretcookie123 https://admin:hunter2@db.internal/path?token=xyz',
        },
        {
          type: 'turn',
          at: '2026-12-12T10:04:00.000Z',
          turnId: 'om_turn222222',
          status: 'failed',
          terminalStatus: 'failed',
          toolFiles: [{ seq: 1, toolName: 'read', file: 'tools/t-002.json', truncated: false }],
          toolFilesOmitted: 2,
          usage: { input_tokens: 80, output_tokens: 15 },
          lsOut: 'total 0\ndrwx------@  3 zhangsan  staff   96 Dec 12 22:24 .\n',
          pem: '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG\n-----END PRIVATE KEY-----',
        },
      ],
      {
        origin: {
          schemaVersion: 1, kind: 'origin.json', larkAppId: 'cli_a1b2c3d4e5f6',
          sessionId: 'sess-1111-2222', chatId: 'oc_998877665544',
          value: [{ kind: 'trigger', messageId: 'om_root123456789', text: 'From /home/ops/app by ou_alice1234567' }],
        },
      },
    );

    const fixedNow = () => new Date('2026-12-13T00:00:00.000Z');
    const r1 = await captureRun(['export', '--dir', traceDir, '--out', out1, '--contributor', 'team-a', '--json'], { now: fixedNow });
    expect(r1.code).toBe(0);
    const r2 = await captureRun(['export', '--dir', traceDir, '--out', out2, '--contributor', 'team-a', '--json'], { now: fixedNow });
    expect(r2.code).toBe(0);

    const text1 = readFileSync(out1, 'utf8');
    const bundle1 = JSON.parse(text1) as TraceBundleV1;
    const bundle2 = JSON.parse(readFileSync(out2, 'utf8')) as TraceBundleV1;

    expect(bundle1.schemaVersion).toBe(TRACE_BUNDLE_SCHEMA_VERSION);
    expect(bundle1.format).toBe(TRACE_BUNDLE_FORMAT);
    expect(bundle1.redacted).toBe(true);
    expect(bundle1.traceCount).toBe(1);
    expect(bundle1.sha256).toBe(computeTracesSha256(bundle1.traces));

    // Zero raw Feishu IDs, secrets, host paths, or real names.
    for (const forbidden of [
      'cli_a1b2c3d4e5f6', 'ou_alice1234567', 'oc_998877665544', 'on_union9876543', 'om_root123456789', 'omt_thread7777',
      'sk-testsecret', 'eyJhbGciOiJIUzI1NiJ9', 'secretcookie123', 'hunter2', 'should-be-redacted-value', 'MIIBVQIBADANBgkqhkiG',
      'zhangsan', 'ZhangSan', 'RealName', '核心告警', '/home/ops/app', 'secret-repo',
    ]) {
      expect(text1, forbidden).not.toContain(forbidden);
    }

    const rec1 = bundle1.traces[0]!;
    const rec2 = bundle2.traces[0]!;
    expect(rec1.traceId).toBe('sess-1111-2222');
    expect(rec2.traceId).toBe('sess-1111-2222');
    expect(rec1.mode).toBe('general');
    expect(rec1.scope).toBe('thread');
    expect(rec1.chatRef).toMatch(/^c_[a-f0-9]{12}$/);
    expect(rec1.chatLabel).toBeUndefined();
    expect(rec1.meta.workingDir).toBe('<workspace>');
    expect(rec1.meta.transcriptPath).toBe('<workspace>');
    expect(rec1.meta.chatName).toBeUndefined();
    expect(rec1.events[0]!.apiKey).toBe('<redacted>');
    // Intra-bundle correlation preserved.
    expect(rec1.meta.chatId).toBe(rec1.chatRef);
    expect(rec1.events[0]!.note).toContain(String(rec1.events[0]!.senderOpenId));
    expect(rec1.events[0]!.note).toContain(rec1.chatRef);
    expect(rec1.events[0]!.note).toContain(String(rec1.meta.larkAppId));
    // Distinct random salt across exports produces distinct pseudonyms.
    expect(rec1.chatRef).not.toBe(rec2.chatRef);
    expect(rec1.events[0]!.senderOpenId).not.toBe(rec2.events[0]!.senderOpenId);
    // Numeric token metrics are preserved (not scrubbed as secret keys).
    expect(rec1.metrics).toEqual({
      toolCallCount: 5,
      errorCount: 1,
      durationMs: 300_000,
      inputTokens: 200,
      outputTokens: 60,
    });

    // --keep-names preserves chatLabel while still scrubbing IDs.
    expect((await captureRun(['export', '--dir', traceDir, '--out', outNames, '--keep-names', '--json'])).code).toBe(0);
    const namesBundle = JSON.parse(readFileSync(outNames, 'utf8')) as TraceBundleV1;
    expect(namesBundle.traces[0]!.chatLabel).toBe('核心告警-张三群');
    expect(namesBundle.traces[0]!.chatRef).toMatch(/^c_[a-f0-9]{12}$/);

    // --no-redact retains raw IDs, paths and chatName.
    expect((await captureRun(['export', '--dir', traceDir, '--out', outRaw, '--no-redact', '--json'])).code).toBe(0);
    const rawBundle = JSON.parse(readFileSync(outRaw, 'utf8')) as TraceBundleV1;
    expect(rawBundle.redacted).toBe(false);
    expect(rawBundle.traces[0]!.chatRef).toBe('oc_998877665544');
    expect(rawBundle.traces[0]!.meta.workingDir).toBe('/Users/zhangsan/secret-repo');
    expect(rawBundle.traces[0]!.chatLabel).toBe('核心告警-张三群');
  });

  it('filters by --mode and --since and truncates oversized event streams while keeping metrics', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const manyEvents = Array.from({ length: MAX_EXPORTED_EVENTS_PER_TRACE + 25 }, (_, i) => ({
      type: 'tool_call', at: '2026-12-10T00:00:00.000Z', seq: i,
    }));
    writeRawTrace(traceDir, '2026-12-10', 'old-oncall', {
      sessionId: 'old-oncall-1', chatId: 'oc_1', chatType: 'group', traceMode: 'oncall',
      createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:01:00.000Z', status: 'closed', turnCount: 1,
    }, manyEvents);
    writeRawTrace(traceDir, '2026-12-15', 'new-general', {
      sessionId: 'new-general-1', chatId: 'oc_2', chatType: 'p2p', traceMode: 'general',
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:02:00.000Z', status: 'active', turnCount: 3,
    });

    const outAll = join(root, 'all.json');
    expect((await captureRun(['export', '--dir', traceDir, '--out', outAll, '--json'])).code).toBe(0);
    const all = JSON.parse(readFileSync(outAll, 'utf8')) as TraceBundleV1;
    expect(all.traceCount).toBe(2);
    const old = all.traces.find(t => t.traceId === 'old-oncall-1')!;
    expect(old.events.length).toBe(MAX_EXPORTED_EVENTS_PER_TRACE);
    expect(old.eventsTruncated).toBe(true);
    expect(old.metrics.toolCallCount).toBe(MAX_EXPORTED_EVENTS_PER_TRACE + 25);
    expect(all.traces.find(t => t.traceId === 'new-general-1')!.scope).toBe('p2p');

    const outFiltered = join(root, 'filtered.json');
    expect((await captureRun(['export', '--dir', traceDir, '--out', outFiltered, '--mode', 'general', '--since', '2026-12-12T00:00:00Z'])).code).toBe(0);
    const filtered = JSON.parse(readFileSync(outFiltered, 'utf8')) as TraceBundleV1;
    expect(filtered.traces.map(t => t.traceId)).toEqual(['new-general-1']);

    // Byte-cap truncation (> 2 MiB) & Feishu-ID-shaped sessionId pseudonymization.
    const bigRoot = makeTempDir();
    const bigDir = join(bigRoot, 'traces');
    const bigEvents = Array.from({ length: 50 }, (_, i) => ({
      type: 'tool_call', at: '2026-12-16T00:00:00.000Z', seq: i, payload: 'x'.repeat(60 * 1024),
    }));
    writeRawTrace(bigDir, '2026-12-16', 'big', {
      sessionId: 'ou_rawsession999', chatId: 'oc_raw999', chatType: 'group', traceMode: 'general',
      createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:01:00.000Z', status: 'closed', turnCount: 1,
    }, bigEvents);
    const bigOut = join(bigRoot, 'big.json');
    expect((await captureRun(['export', '--dir', bigDir, '--out', bigOut, '--json'])).code).toBe(0);
    const bigText = readFileSync(bigOut, 'utf8');
    expect(bigText).not.toContain('ou_rawsession999');
    const bigBundle = JSON.parse(bigText) as TraceBundleV1;
    expect(bigBundle.traces[0]!.traceId).toMatch(/^tr_[a-f0-9]{24}$/);
    expect(bigBundle.traces[0]!.sessionId).toMatch(/^u_[a-f0-9]{12}$/);
    expect(bigBundle.traces[0]!.eventsTruncated).toBe(true);
    expect(bigBundle.traces[0]!.events.length).toBeLessThan(50);
    expect(bigBundle.traces[0]!.metrics.toolCallCount).toBe(50);
  });
});

describe('import verification, deduplication, tar.gz and stats', () => {
  it('supports .tar.gz export/import, deduplicates across separate salted exports, and reports stats on both dir kinds', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const hubDir = join(root, 'hub');
    writeRawTrace(traceDir, '2026-12-12', 't1', {
      sessionId: 'trace-alpha', chatId: 'oc_1', chatType: 'group', traceMode: 'oncall',
      createdAt: '2026-12-12T01:00:00.000Z', updatedAt: '2026-12-12T01:01:00.000Z', status: 'closed', turnCount: 4,
      loadedSkills: [{ name: 'triage' }, { name: 'deploy' }],
    }, [{ type: 'turn', status: 'success', toolFiles: [{ seq: 1 }, { seq: 2 }] }]);
    writeRawTrace(traceDir, '2026-12-12', 't2', {
      sessionId: 'trace-beta', chatId: 'oc_2', chatType: 'p2p', traceMode: 'general',
      createdAt: '2026-12-12T02:00:00.000Z', updatedAt: '2026-12-12T02:01:00.000Z', status: 'active', turnCount: 2,
      loadedSkills: [{ name: 'triage' }],
    }, [{ type: 'turn', status: 'failed', toolFiles: [] }]);

    const tgz = join(root, 'bundle.tar.gz');
    const json2 = join(root, 'bundle2.json');
    expect((await captureRun(['export', '--dir', traceDir, '--out', tgz, '--contributor', 'alice', '--json'])).code).toBe(0);
    expect((await captureRun(['export', '--dir', traceDir, '--out', json2, '--contributor', 'bob', '--json'])).code).toBe(0);

    const imp1 = await captureRun(['import', '--in', tgz, '--dir', hubDir, '--verify', '--json']);
    expect(imp1.code).toBe(0);
    expect(JSON.parse(imp1.stdout[0]!)).toMatchObject({ ok: true, verified: true, imported: 2, skipped: 0, total: 2 });
    expect(existsSync(join(hubDir, 'records', 'trace-alpha.json'))).toBe(true);
    expect(existsSync(join(hubDir, 'index.jsonl'))).toBe(true);

    // Re-importing a second export with a different random salt deduplicates by traceId.
    const imp2 = await captureRun(['import', '--in', json2, '--dir', hubDir, '--json']);
    expect(imp2.code).toBe(0);
    expect(JSON.parse(imp2.stdout[0]!)).toMatchObject({ ok: true, imported: 0, skipped: 2, total: 2 });

    // Deleting index.jsonl and re-importing heals the index without duplicating records.
    unlinkSync(join(hubDir, 'index.jsonl'));
    const imp3 = await captureRun(['import', '--in', json2, '--dir', hubDir, '--json']);
    expect(imp3.code).toBe(0);
    expect(readFileSync(join(hubDir, 'index.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);

    const hubStats = JSON.parse((await captureRun(['stats', '--dir', hubDir, '--json'])).stdout[0]!);
    expect(hubStats).toMatchObject({
      ok: true, sourceKind: 'hub', totalTraces: 2,
      byMode: { oncall: 1, general: 1 },
      byStatus: { closed: 1, active: 1 },
      avgTurns: 3, avgTools: 1, avgErrors: 0.5,
      topSkills: [{ skill: 'triage', count: 2 }, { skill: 'deploy', count: 1 }],
    });

    const rawStats = JSON.parse((await captureRun(['stats', '--dir', traceDir, '--json'])).stdout[0]!);
    expect(rawStats).toMatchObject({
      ok: true, sourceKind: 'trace_dir', totalTraces: 2,
      byMode: { oncall: 1, general: 1 },
      byContributor: { local: 2 },
      avgTurns: 3, avgTools: 1, avgErrors: 0.5,
    });
  });

  it('rejects tampered sha256, invalid traceId traversal, prototype pollution keys, bad schema and symlinks', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'hub');
    const makeRecord = (traceId: string) => ({
      traceId, sessionId: 's1', mode: 'general' as const, scope: 'chat' as const, status: 'closed',
      chatRef: 'c_1234567890ab', createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:01:00.000Z',
      closedAt: '2026-12-12T00:01:00.000Z', turnCount: 1, loadedSkills: [], meta: {}, events: [],
      metrics: { toolCallCount: 0, errorCount: 0 },
    });
    const makeBundle = (traces: ReturnType<typeof makeRecord>[], overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 1, format: TRACE_BUNDLE_FORMAT, exportedAt: '2026-12-12T00:00:00.000Z',
      contributor: 'alice', redacted: true, traceCount: traces.length,
      sha256: computeTracesSha256(traces), traces, ...overrides,
    });

    const tryImport = async (name: string, content: string | Buffer) => {
      const p = join(root, name);
      writeFileSync(p, content);
      return captureRun(['import', '--in', p, '--dir', hubDir, '--json']);
    };

    // Tampered payload
    const valid = makeBundle([makeRecord('ok-1')]);
    valid.traces[0]!.turnCount = 99;
    expect((await tryImport('tampered.json', JSON.stringify(valid))).code).toBe(1);

    // Wrong schema/format
    expect((await tryImport('bad-ver.json', JSON.stringify(makeBundle([makeRecord('ok-2')], { schemaVersion: 2 })))).code).toBe(1);
    expect((await tryImport('bad-fmt.json', JSON.stringify(makeBundle([makeRecord('ok-3')], { format: 'other' })))).code).toBe(1);

    // Path traversal traceIds (even with matching sha256)
    for (const badId of ['../escape', '..', '.', 'a/b', 'a\\b', 'bad id']) {
      expect((await tryImport(`trav-${badId.replace(/[^a-z]/g, 'x')}.json`, JSON.stringify(makeBundle([makeRecord(badId)])))).code).toBe(1);
    }

    // Prototype pollution (__proto__, constructor, prototype)
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      const protoTraces = `[{"traceId":"p1","sessionId":"s1","mode":"general","scope":"chat","status":"closed","chatRef":"c_1","createdAt":"2026-12-12T00:00:00.000Z","updatedAt":"2026-12-12T00:00:00.000Z","turnCount":1,"loadedSkills":[],"meta":{"${badKey}":{"polluted":true}},"events":[],"metrics":{"toolCallCount":0,"errorCount":0}}]`;
      expect((await tryImport(`proto-${badKey}.json`, `{"schemaVersion":1,"format":"botmux-trace-bundle","exportedAt":"2026-12-12T00:00:00.000Z","contributor":"a","redacted":true,"traceCount":1,"sha256":"${'0'.repeat(64)}","traces":${protoTraces}}`)).code).toBe(1);
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    // Symlink --out target and symlink --out parent directory
    const symOutTarget = join(root, 'sym-out.json');
    symlinkSync(join(root, 'nonexistent'), symOutTarget);
    expect((await captureRun(['export', '--dir', root, '--out', symOutTarget, '--json'])).code).toBe(1);
    const realParent = join(root, 'real-parent');
    mkdirSync(realParent);
    const symParent = join(root, 'sym-parent');
    symlinkSync(realParent, symParent);
    expect((await captureRun(['export', '--dir', root, '--out', join(symParent, 'out.json'), '--json'])).code).toBe(1);

    // Symlink input and symlink hub dir
    const goodPath = join(root, 'good.json');
    writeFileSync(goodPath, JSON.stringify(makeBundle([makeRecord('good-1')])));
    const symIn = join(root, 'sym.json');
    symlinkSync(goodPath, symIn);
    expect((await captureRun(['import', '--in', symIn, '--dir', hubDir, '--json'])).code).toBe(1);

    const realHub = join(root, 'real-hub');
    mkdirSync(realHub);
    const symHub = join(root, 'sym-hub');
    symlinkSync(realHub, symHub);
    expect((await captureRun(['import', '--in', goodPath, '--dir', symHub, '--json'])).code).toBe(1);

    // Invalid tar.gz containing a symlink entry
    const tarHeader = Buffer.alloc(1536, 0);
    tarHeader.write('bundle.json', 0);
    tarHeader.write('0000777\0', 100);
    tarHeader.write('0000000\0', 108);
    tarHeader.write('0000000\0', 116);
    tarHeader.write('00000000000\0', 124);
    tarHeader.write('00000000000\0', 136);
    tarHeader.fill(0x20, 148, 156);
    tarHeader[156] = 0x32; // '2' symlink
    tarHeader.write('ustar\0', 257);
    tarHeader.write('00', 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += tarHeader[i]!;
    tarHeader.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    expect((await tryImport('sym-entry.tar.gz', gzipSync(tarHeader))).code).toBe(1);

    // '..' in --dir / --out / --in rejected (use string concat so path.join does not strip '..')
    expect((await captureRun(['export', '--dir', `${root}/../x`, '--out', join(root, 'o.json')])).code).toBe(1);
    expect((await captureRun(['export', '--dir', root, '--out', `${root}/../o.json`])).code).toBe(1);
    expect((await captureRun(['import', '--in', `${root}/../good.json`, '--dir', hubDir])).code).toBe(1);

    // Envelope hashing is key-order independent.
    expect(computeBundleEnvelopeSha256({ b: 1, a: [2, { d: 3, c: 4 }] }))
      .toBe(computeBundleEnvelopeSha256({ a: [2, { c: 4, d: 3 }], b: 1 }));
    // None of the rejected bundles created records in hubDir
    expect(existsSync(join(hubDir, 'records'))).toBe(false);
  });
});

describe('P0/P1/P2 R1b regressions', () => {
  it('redacts nested and truncated conversationDelta JSON names, group names, directory slugs, tags, paths, 6 Feishu ID boundaries, dynamic keys and top-level fields while keeping skill/tool names', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const out = join(root, 'nested.json');

    const validNestedJson = JSON.stringify({
      success: true,
      mentioned: [{ open_id: 'ou_x', name: '林示例' }],
      chatName: '测试核心群-林示例',
      nested: { display_name: 'DemoMemberOne', realName: '示例真名' },
      tools: [{ name: 'bash', toolName: 'bash' }],
    });
    const doubleEscapedInner = JSON.stringify({
      template: '{from_user} invited {to_chatters}.',
      from_user: ['示例成员甲'],
      to_chatters: ['示例成员乙'],
    });
    // Truncated JSON string (cannot be parsed by JSON.parse) mirroring real tool output truncation.
    const truncatedNestedJson = `{\n  "chatId": "oc_1",\n  "senderName": "陈示例",\n  "chat_name": "测试核心群-林示例",\n  "messages": [\n    {"content": ${JSON.stringify(doubleEscapedInner)},\n     "senderName": "示例尾截断…`;

    writeRawTrace(
      traceDir,
      '2026-12-12',
      '20261212-120000-测试核心群-DemoSlug-sess9999',
      {
        sessionId: 'sess-nested-1',
        larkAppId: 'cli_a',
        cliId: 'cli_custom99',
        status: 'failed_for_ou_1:/opt/secret/app',
        chatId: 'oc_1',
        chatType: 'group',
        chatName: '测试核心群-林示例',
        traceMode: 'general',
        createdAt: '2026-12-12T12:00:00.000Z',
        updatedAt: '2026-12-12T12:01:00.000Z',
        turnCount: 2,
        loadedSkills: [{ name: 'incident-triage', path: '/srv/team/skills/incident-triage/SKILL.md', sha256: 'b'.repeat(64) }],
        dynamicMap: {
          ou_member1: { nickName: '示例昵称', value: 'ok' },
          prefix_oc_2: 'from cwd:/Users/demoaccount/repo PATH=/opt/company/workspace:/srv/team/project',
          '/mnt/data/repository': 'kept-under-workspace-key',
        },
        relCheck: { filePath: 'src/cli/trace-command.ts' },
        absCheck: { filePath: '/opt/company/secret.ts' },
      },
      [
        {
          type: 'turn',
          at: '2026-12-12T12:00:10.000Z',
          // Free-text mention appears BEFORE the structured senderName in the later message (two-pass test).
          note: 'Early mention of 林示例, 陈示例, DemoMemberOne, 示例成员甲, DemoSlug, 20261212-120000-测试核心群-DemoSlug-sess9999, /var/log/app.log, /etc/service.conf, /private/tmp/run, file:///Users/demoaccount/doc, prefix_ou_z, on_1, om_2, omt_3, https://demoacct@internal.example/v1',
          prompt: '<sender open_id="ou_x" name="标签示例人">hi <at user_id="ou_y">被艾特人</at></sender>',
          toolFiles: [{ seq: 1, toolName: 'bash' }],
          conversationDelta: {
            messages: [
              { author: 'assistant', event: { evidence: { output: { text: validNestedJson } } } },
              { author: 'assistant', event: { evidence: { output: { text: truncatedNestedJson } } } },
            ],
          },
        },
        {
          type: 'turn',
          at: '2026-12-12T12:00:20.000Z',
          // Verify skill/tool objects with `name` are NOT misclassified as people.
          skills: [{ name: 'release-check', sha256: 'c'.repeat(64) }],
          tools: [{ name: 'grep', callId: 'call-1' }],
        },
      ],
      {
        summary: { value: { signal: '林示例 reported issue in 测试核心群-林示例', notes: 'See DemoSlug and 标签示例人' } },
      },
    );

    const res = await captureRun(['export', '--dir', traceDir, '--out', out, '--json']);
    expect(res.code).toBe(0);
    const rawText = readFileSync(out, 'utf8');
    for (const forbidden of [
      '林示例', '陈示例', 'DemoMemberOne', '示例真名', '示例成员甲', '示例成员乙', '示例尾截断',
      '示例昵称', '标签示例人', '被艾特人', '测试核心群', 'DemoSlug',
      'cli_a', 'cli_custom99', 'ou_x', 'ou_y', 'ou_z', 'ou_1', 'ou_member1', 'oc_1', 'oc_2', 'on_1', 'om_2', 'omt_3',
      '/srv/team/project', '/opt/company/workspace', '/mnt/data/repository', '/var/log/app.log',
      '/etc/service.conf', '/private/tmp/run', '/Users/demoaccount', 'demoacct@', '/opt/company/secret.ts',
    ]) {
      expect(rawText, forbidden).not.toContain(forbidden);
    }
    const bundle = JSON.parse(rawText) as TraceBundleV1;
    const rec = bundle.traces[0]!;
    expect(rec.loadedSkills).toEqual(['incident-triage']);
    expect(rec.cliId).not.toContain('cli_');
    expect(rec.status).not.toContain('ou_');
    expect(rec.status).not.toContain('/opt/');
    // Skill/tool names and relative code paths stay intact.
    expect(rawText).toContain('release-check');
    expect(rawText).toContain('"bash"');
    expect(rawText).toContain('"grep"');
    expect((rec.meta.relCheck as { filePath: string }).filePath).toBe('src/cli/trace-command.ts');
    expect((rec.meta.absCheck as { filePath: string }).filePath).toBe('<workspace>');
    // Dynamic object keys with raw Feishu IDs are pseudonymized while non-secret values remain intact.
    const dynMap = rec.meta.dynamicMap as Record<string, unknown>;
    const dynKeys = Object.keys(dynMap);
    expect(dynKeys.every(k => !/(?:cli|ou|oc|on|om|omt)_/.test(k))).toBe(true);
    const memberKey = dynKeys.find(k => /^u_[a-f0-9]{12}$/.test(k));
    expect(memberKey).toBeDefined();
    expect(dynMap[memberKey!]).toEqual({ nickName: '<person>', value: 'ok' });

    // Per-trace isolation: a name collected in trace A must not bleed into trace B.
    const isoDir = join(root, 'iso');
    writeRawTrace(isoDir, '2026-12-12', 'a', {
      sessionId: 'iso-a', chatId: 'oc_10', traceMode: 'general',
      createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', turnCount: 1,
    }, [{ type: 'turn', senderName: 'UniquePersonAlpha' }]);
    writeRawTrace(isoDir, '2026-12-12', 'b', {
      sessionId: 'iso-b', chatId: 'oc_11', traceMode: 'general',
      createdAt: '2026-12-12T02:00:00Z', updatedAt: '2026-12-12T02:00:00Z', turnCount: 1,
    }, [{ type: 'turn', note: 'Contains UniquePersonAlpha token' }]);
    const isoOut = join(root, 'iso.json');
    expect((await captureRun(['export', '--dir', isoDir, '--out', isoOut, '--json'])).code).toBe(0);
    const isoBundle = JSON.parse(readFileSync(isoOut, 'utf8')) as TraceBundleV1;
    expect(JSON.stringify(isoBundle.traces[0])).not.toContain('UniquePersonAlpha');
    expect(JSON.stringify(isoBundle.traces[1])).toContain('UniquePersonAlpha');

    // Prompt-title folder slugs (no meta.chatName) and generic 2-char group names do not over-redact ordinary prose.
    const preciseDir = join(root, 'precise');
    writeRawTrace(preciseDir, '2026-12-12', '20261212-130000-检查-订单-超时-日志-原因-sess5555', {
      sessionId: 'prec-title', chatId: 'oc_20', traceMode: 'general',
      createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', turnCount: 1,
    }, [{ type: 'turn', note: '正在检查订单超时日志原因，未发现异常' }]);
    writeRawTrace(preciseDir, '2026-12-12', '20261212-130100-测试-sess6666', {
      sessionId: 'prec-generic', chatId: 'oc_21', chatName: '测试', traceMode: 'general',
      createdAt: '2026-12-12T02:00:00Z', updatedAt: '2026-12-12T02:00:00Z', turnCount: 1,
    }, [{ type: 'turn', note: '单元测试全部通过' }]);
    const preciseOut = join(root, 'precise.json');
    expect((await captureRun(['export', '--dir', preciseDir, '--out', preciseOut, '--json'])).code).toBe(0);
    const preciseBundle = JSON.parse(readFileSync(preciseOut, 'utf8')) as TraceBundleV1;
    expect(preciseBundle.traces[0]!.events[0]!.note).toBe('正在检查订单超时日志原因，未发现异常');
    expect(preciseBundle.traces[1]!.meta.chatName).toBeUndefined();
    expect(preciseBundle.traces[1]!.chatLabel).toBeUndefined();
    expect(preciseBundle.traces[1]!.events[0]!.note).toBe('单元测试全部通过');

    // Final leak check fails closed with TraceRedactionLeakError on residual raw ID/name/PEM.
    const base = createExportRedactionBase(Buffer.alloc(32, 7), false);
    const tr = base.forTrace();
    tr.collect({ senderName: 'LeakTargetName' });
    expect(() => tr.assertNoLeak('{"x":"ou_leak1"}')).toThrow(TraceRedactionLeakError);
    expect(() => tr.assertNoLeak('{"x":"LeakTargetName"}')).toThrow(TraceRedactionLeakError);
    expect(() => tr.assertNoLeak('{"x":"-----BEGIN RSA PRIVATE KEY-----"}')).toThrow(TraceRedactionLeakError);

    // Export fails closed (writes no file) if traceId embeds a collected person name.
    const leakDir = join(root, 'leak-id');
    writeRawTrace(leakDir, '2026-12-12', 'l1', {
      sessionId: 'LeakTargetName', chatId: 'oc_12', traceMode: 'general',
      createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', turnCount: 1,
    }, [{ type: 'turn', senderName: 'LeakTargetName' }]);
    const leakOut = join(root, 'leak-out.json');
    const leakRes = await captureRun(['export', '--dir', leakDir, '--out', leakOut, '--json']);
    expect(leakRes.code).toBe(1);
    expect(JSON.parse(leakRes.stdout[0]!).error).not.toContain('LeakTargetName');
    expect(existsSync(leakOut)).toBe(false);
  });

  it('isolates protected sessions across export (including --no-redact) and stats, and fails closed on corrupt protection stores', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const botsJson = join(root, 'bots.json');
    writeFileSync(botsJson, JSON.stringify([
      { larkAppId: 'cli_normal', larkAppSecret: 'x', oncallChats: [{ chatId: 'oc_bound', workingDir: '/repo' }] },
      { larkAppId: 'cli_prot_bot', larkAppSecret: 'x', protectedResults: true },
    ]));

    // 1. Clean session recorded & verified unprotected.
    writeRawTrace(traceDir, '2026-12-12', 'clean', {
      sessionId: 's-clean', larkAppId: 'cli_normal', chatId: 'oc_clean', traceMode: 'general',
      createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'public-skill' }],
    });
    // 2. Recorded first, later flagged in ProtectedResultStore.
    writeRawTrace(traceDir, '2026-12-12', 'store-prot', {
      sessionId: 's-store-prot', larkAppId: 'cli_normal', chatId: 'oc_storeprot', traceMode: 'general',
      createdAt: '2026-12-12T02:00:00Z', updatedAt: '2026-12-12T02:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'secret-store-skill' }],
    }, [{ type: 'turn', note: 'pre-protection sensitive text' }]);
    // 3. Recorded first, later session.protectedResults=true in sessions.db.
    writeRawTrace(traceDir, '2026-12-12', 'sess-prot', {
      sessionId: 's-sess-prot', larkAppId: 'cli_normal', chatId: 'oc_sessprot', traceMode: 'general',
      createdAt: '2026-12-12T03:00:00Z', updatedAt: '2026-12-12T03:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'secret-sess-skill' }],
    });
    // 4. Bot-level protectedResults=true.
    writeRawTrace(traceDir, '2026-12-12', 'bot-prot', {
      sessionId: 's-bot-prot', larkAppId: 'cli_prot_bot', chatId: 'oc_botprot', traceMode: 'general',
      createdAt: '2026-12-12T04:00:00Z', updatedAt: '2026-12-12T04:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'secret-bot-skill' }],
    });
    // 5. meta.protectedGap=true.
    writeRawTrace(traceDir, '2026-12-12', 'gap-prot', {
      sessionId: 's-gap-prot', larkAppId: 'cli_normal', chatId: 'oc_gap', traceMode: 'general',
      protectedGap: true,
      createdAt: '2026-12-12T05:00:00Z', updatedAt: '2026-12-12T05:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'secret-gap-skill' }],
    });
    // 6. Historical turn_redacted event in events.jsonl.
    writeRawTrace(traceDir, '2026-12-12', 'evt-prot', {
      sessionId: 's-evt-prot', larkAppId: 'cli_normal', chatId: 'oc_evt', traceMode: 'general',
      createdAt: '2026-12-12T06:00:00Z', updatedAt: '2026-12-12T06:00:00Z', turnCount: 1,
      loadedSkills: [{ name: 'secret-evt-skill' }],
    }, [{ type: 'turn_redacted', reason: 'protected_results' }]);

    const prs = new ProtectedResultStore(dataDir);
    prs.begin({
      appId: 'cli_normal', pluginId: 'data', sessionId: 's-store-prot', turnId: 'om_turn1',
      ownerUnionId: 'on_owner1', chatId: 'oc_storeprot',
    }, 'del-1', 'a'.repeat(64));
    seedPersistedSessionRows(dataDir, 'cli_normal', {
      's-clean': { sessionId: 's-clean', status: 'active', protectedResults: false },
      's-sess-prot': { sessionId: 's-sess-prot', status: 'active', protectedResults: true },
    });

    const out = join(root, 'out.json');
    const exp = await captureRun(['export', '--dir', traceDir, '--out', out, '--data-dir', dataDir, '--no-redact', '--json']);
    expect(exp.code).toBe(0);
    const expData = JSON.parse(exp.stdout[0]!);
    expect(expData).toMatchObject({ traceCount: 1, skippedProtected: 5, protectionStatus: 'verified' });
    const bundle = JSON.parse(readFileSync(out, 'utf8')) as TraceBundleV1;
    expect(bundle.traces.map(t => t.traceId)).toEqual(['s-clean']);
    expect(readFileSync(out, 'utf8')).not.toContain('pre-protection sensitive text');

    const st = await captureRun(['stats', '--dir', traceDir, '--data-dir', dataDir, '--json']);
    expect(st.code).toBe(0);
    const stData = JSON.parse(st.stdout[0]!);
    expect(stData.protectedTraceCount).toBe(5);
    expect(stData.topSkills).toEqual([{ skill: 'public-skill', count: 1 }]);

    // Corrupt protection store fails closed (skips even s-clean and marks unverifiable).
    const badPrsFile = join(dataDir, 'protected-results-v1', `${createHash('sha256').update('oc_bad').digest('hex')}.json`);
    writeFileSync(badPrsFile, '{corrupt', { mode: 0o600 });
    chmodSync(badPrsFile, 0o600);
    const outCorrupt = join(root, 'out-corrupt.json');
    const expCorrupt = await captureRun(['export', '--dir', traceDir, '--out', outCorrupt, '--data-dir', dataDir, '--json']);
    expect(expCorrupt.code).toBe(0);
    const corruptData = JSON.parse(expCorrupt.stdout[0]!);
    expect(corruptData).toMatchObject({ traceCount: 0, skippedProtected: 6 });
    expect(corruptData.skippedUnverifiableProtection).toBeGreaterThanOrEqual(1);
  });

  it('infers legacy trace modes consistently, supports --mode unknown, and annotates unverified protection context', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(root, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_a', larkAppSecret: 'x', oncallChats: [{ chatId: 'oc_bound', workingDir: '/repo' }] },
    ]));
    writeRawTrace(traceDir, '2026-12-12', 'legacy-unbound', {
      sessionId: 'leg-u', larkAppId: 'cli_a', chatId: 'oc_unbound',
      createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', turnCount: 1,
    });
    writeRawTrace(traceDir, '2026-12-12', 'legacy-bound', {
      sessionId: 'leg-b', larkAppId: 'cli_a', chatId: 'oc_bound',
      createdAt: '2026-12-12T02:00:00Z', updatedAt: '2026-12-12T02:00:00Z', turnCount: 1,
    });
    writeRawTrace(traceDir, '2026-12-12', 'legacy-p2p', {
      sessionId: 'leg-p', larkAppId: 'cli_a', chatId: 'oc_dm', chatType: 'p2p',
      createdAt: '2026-12-12T03:00:00Z', updatedAt: '2026-12-12T03:00:00Z', turnCount: 1,
    });

    const outAll = join(root, 'all.json');
    const expAll = await captureRun(['export', '--dir', traceDir, '--out', outAll, '--data-dir', dataDir, '--json']);
    expect(expAll.code).toBe(0);
    expect(JSON.parse(expAll.stdout[0]!).protectionStatus).toBe('unverified');
    const bundle = JSON.parse(readFileSync(outAll, 'utf8')) as TraceBundleV1;
    expect(Object.fromEntries(bundle.traces.map(t => [t.traceId, t.mode]))).toEqual({
      'leg-u': 'unknown',
      'leg-b': 'oncall',
      'leg-p': 'general',
    });

    const outUnknown = join(root, 'unknown.json');
    expect((await captureRun(['export', '--dir', traceDir, '--out', outUnknown, '--data-dir', dataDir, '--mode', 'unknown'])).code).toBe(0);
    expect((JSON.parse(readFileSync(outUnknown, 'utf8')) as TraceBundleV1).traces.map(t => t.traceId)).toEqual(['leg-u']);

    const st = JSON.parse((await captureRun(['stats', '--dir', traceDir, '--data-dir', dataDir, '--json'])).stdout[0]!);
    expect(st.byMode).toEqual({ oncall: 1, general: 1, unknown: 1 });
    expect(st.protectionStatus).toBe('unverified');
  });

  it('reconciles orphan hub records, drops stale index entries, preserves original contributor/redacted on rebuild, and handles prototype keys in stats', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'hub');
    const makeRec = (traceId: string, createdAt: string, status = 'closed') => ({
      traceId, sessionId: traceId, mode: 'general' as const, scope: 'chat' as const, status,
      chatRef: 'c_1234567890ab', createdAt, updatedAt: createdAt, closedAt: createdAt,
      turnCount: 1, loadedSkills: ['triage'], meta: {}, events: [],
      metrics: { toolCallCount: 1, errorCount: 0 },
    });
    const writeBundle = (name: string, contributor: string, redacted: boolean, traces: ReturnType<typeof makeRec>[]) => {
      const base = {
        schemaVersion: 1 as const, format: TRACE_BUNDLE_FORMAT, exportedAt: '2026-12-12T00:00:00.000Z',
        contributor, redacted, traceCount: traces.length, traces,
      };
      const bundle = { ...base, sha256: computeTracesSha256(traces), envelopeSha256: computeBundleEnvelopeSha256(base) };
      const p = join(root, name);
      writeFileSync(p, JSON.stringify(bundle));
      return p;
    };

    const bA = writeBundle('a.json', 'alice', true, [makeRec('rec-a', '2026-12-12T01:00:00Z', 'constructor')]);
    const bB = writeBundle('b.json', 'alice', true, [makeRec('rec-b', '2026-12-12T02:00:00Z', 'toString')]);
    const bC = writeBundle('c.json', 'constructor', true, [makeRec('rec-c', '2026-12-12T03:00:00Z', '__proto__')]);
    const bDup = writeBundle('dup.json', 'mallory', false, [makeRec('rec-a', '2026-12-12T01:00:00Z')]);

    expect((await captureRun(['import', '--in', bA, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);
    expect((await captureRun(['import', '--in', bB, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);
    // Simulate crash after writing rec-b.json before updating index.jsonl, plus a stale index entry.
    const indexPath = join(hubDir, 'index.jsonl');
    const keptLine = readFileSync(indexPath, 'utf8').trim().split('\n').find(l => l.includes('rec-a'))!;
    writeFileSync(indexPath, `${keptLine}\n${JSON.stringify({ ...makeRec('stale-ghost', '2026-12-12T00:00:00Z'), contributor: 'ghost' })}\n`);

    // Stats immediately counts rec-b and excludes stale-ghost without mutating index.jsonl.
    const stMid = JSON.parse((await captureRun(['stats', '--dir', hubDir, '--json'])).stdout[0]!);
    expect(stMid.totalTraces).toBe(2);

    // Importing rec-c reconciles rec-b into index.jsonl and removes stale-ghost.
    expect((await captureRun(['import', '--in', bC, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);
    const lines = readFileSync(indexPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines.map(l => l.traceId)).toEqual(['rec-a', 'rec-b', 'rec-c']);

    // Delete index.jsonl and import same rec-a from mallory (redacted=false): original alice/true must win.
    unlinkSync(indexPath);
    expect((await captureRun(['import', '--in', bDup, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);
    const rebuilt = readFileSync(indexPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(rebuilt.find(l => l.traceId === 'rec-a')).toMatchObject({ contributor: 'alice', redacted: true });

    // P2-1: prototype-keyed status and contributor values count cleanly without touching Object.prototype.
    const stFinal = JSON.parse((await captureRun(['stats', '--dir', hubDir, '--json'])).stdout[0]!);
    expect(stFinal.byStatus.constructor).toBe(1);
    expect(stFinal.byStatus.toString).toBe(1);
    expect(Object.getOwnPropertyDescriptor(stFinal.byStatus, '__proto__')?.value).toBe(1);
    expect(stFinal.byContributor.constructor).toBe(1);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('enforces envelopeSha256 and --verify semantics, size budgets, symlink ancestor checks, and split event scan flags', async () => {
    const root = makeTempDir();

    // P1-10 & P2-5: envelopeSha256 and --verify.
    const rec = {
      traceId: 'env-1', sessionId: 'env-1', mode: 'general' as const, scope: 'chat' as const, status: 'closed',
      chatRef: 'c_1234567890ab', createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
      closedAt: '2026-12-12T00:00:00.000Z', turnCount: 1, loadedSkills: [], meta: {}, events: [],
      metrics: { toolCallCount: 0, errorCount: 0 },
    };
    const traces = [rec];
    const base = {
      schemaVersion: 1 as const, format: TRACE_BUNDLE_FORMAT, exportedAt: '2026-12-12T00:00:00.000Z',
      contributor: 'alice', redacted: true, traceCount: 1, traces,
    };
    const sha256 = computeTracesSha256(traces);
    expect(sha256).toBe('153307116cf2b07bd5865f0eeef08465c3b1ea0bb509d9502713a1032a6e6777');
    const envelopeSha256 = computeBundleEnvelopeSha256(base);
    expect(envelopeSha256).toBe('e8b5e4181af3b3d804b4489c68c46641f3d6fbb0512b7f84740bf73451743e64');

    const legacyPath = join(root, 'legacy.json');
    writeFileSync(legacyPath, JSON.stringify({ ...base, sha256 }));
    // --verify rejects legacy bundle lacking envelopeSha256.
    expect((await captureRun(['import', '--in', legacyPath, '--dir', join(root, 'hub-v'), '--verify', '--json'])).code).toBe(1);
    // Without --verify, legacy bundle still imports with verified=true, envelopeVerified=false, claimsUnauthenticated=true.
    const legRes = await captureRun(['import', '--in', legacyPath, '--dir', join(root, 'hub-l'), '--json']);
    expect(legRes.code).toBe(0);
    expect(JSON.parse(legRes.stdout[0]!)).toMatchObject({ verified: true, envelopeVerified: false, claimsUnauthenticated: true });

    // Tampering contributor/redacted/exportedAt when envelopeSha256 is present is rejected even without --verify.
    for (const [label, patch] of [
      ['contributor', { contributor: 'mallory' }],
      ['redacted', { redacted: false }],
      ['exportedAt', { exportedAt: '2026-12-13T00:00:00.000Z' }],
    ] as const) {
      const badPath = join(root, `tamper-${label}.json`);
      writeFileSync(badPath, JSON.stringify({ ...base, ...patch, sha256, envelopeSha256 }));
      expect((await captureRun(['import', '--in', badPath, '--dir', join(root, 'hub-t'), '--json'])).code, label).toBe(1);
    }
    const validPath = join(root, 'valid.json');
    writeFileSync(validPath, JSON.stringify({ ...base, sha256, envelopeSha256 }));
    const okRes = await captureRun(['import', '--in', validPath, '--dir', join(root, 'hub-ok'), '--verify', '--json']);
    expect(okRes.code).toBe(0);
    expect(JSON.parse(okRes.stdout[0]!)).toMatchObject({ verified: true, envelopeVerified: true, claimsUnauthenticated: true });

    // Help text documents --verify semantics.
    const help = await captureRun(['--help']);
    expect(help.stdout[0]).toContain('envelopeSha256');

    // P1-7: export global bundle budget and index.jsonl write cap (no partial records written).
    const smallDir = join(root, 'small-traces');
    writeRawTrace(smallDir, '2026-12-12', 's1', {
      sessionId: 's1', chatId: 'oc_1', traceMode: 'general',
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', turnCount: 1,
    }, [{ type: 'turn', note: 'x'.repeat(2048) }]);
    const overOut = join(root, 'over.json');
    expect((await captureRun(['export', '--dir', smallDir, '--out', overOut, '--json'], { limits: { maxBundleBytes: 1024 } })).code).toBe(1);
    expect(existsSync(overOut)).toBe(false);
    const overTar = join(root, 'over.tar.gz');
    expect((await captureRun(['export', '--dir', smallDir, '--out', overTar, '--json'], { limits: { maxBundleBytes: 3000 } })).code).toBe(1);
    expect(existsSync(overTar)).toBe(false);

    const cappedHub = join(root, 'capped-hub');
    expect((await captureRun(['import', '--in', validPath, '--dir', cappedHub, '--json'], { limits: { maxIndexBytes: 32 } })).code).toBe(1);
    expect(existsSync(join(cappedHub, 'records', 'env-1.json'))).toBe(false);

    // P1-8: symlink ancestor directory rejected both for existing subdirs and nested creation.
    const realBase = join(root, 'real-base');
    mkdirSync(join(realBase, 'sub'), { recursive: true });
    const symBase = join(root, 'sym-base');
    symlinkSync(realBase, symBase);
    expect((await captureRun(['export', '--dir', join(symBase, 'sub'), '--out', join(root, 'x.json'), '--json'])).code).toBe(1);
    expect((await captureRun(['import', '--in', validPath, '--dir', join(symBase, 'sub', 'new-hub'), '--json'])).code).toBe(1);

    // P1-9: corrupt event line skips without stopping subsequent valid events; scanLimitReached splits cleanly; stats exposes counts.
    const scanDir = join(root, 'scan-traces');
    const corruptTraceDir = writeRawTrace(scanDir, '2026-12-12', 'corrupt', {
      sessionId: 'scan-corrupt', chatId: 'oc_1', traceMode: 'general',
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', turnCount: 1,
    });
    writeFileSync(join(corruptTraceDir, 'events.jsonl'), [
      JSON.stringify({ type: 'tool_call', seq: 1 }),
      '{not-valid-json',
      JSON.stringify({ type: 'tool_call', seq: 2 }),
    ].join('\n') + '\n');
    const scanOut = join(root, 'scan.json');
    expect((await captureRun(['export', '--dir', scanDir, '--out', scanOut, '--json'])).code).toBe(0);
    const corruptRec = (JSON.parse(readFileSync(scanOut, 'utf8')) as TraceBundleV1).traces[0]!;
    expect(corruptRec.events).toHaveLength(2);
    expect(corruptRec.invalidEventCount).toBe(1);
    expect(corruptRec.metricsPartial).toBe(true);
    expect(corruptRec.eventsTruncated).toBeUndefined();
    expect(corruptRec.scanLimitReached).toBeUndefined();

    // Real > 32 MiB boundary check (or exact default constant) for scanLimitReached.
    const hugeDir = join(root, 'huge-traces');
    const hugeTraceDir = writeRawTrace(hugeDir, '2026-12-12', 'huge', {
      sessionId: 'scan-huge', chatId: 'oc_1', traceMode: 'general',
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', turnCount: 1,
    });
    const line = JSON.stringify({ type: 'tool_call', pad: 'a'.repeat(16_000) }) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const copies = Math.ceil(MAX_EVENTS_SCAN_BYTES / lineBytes) + 2;
    writeFileSync(join(hugeTraceDir, 'events.jsonl'), line.repeat(copies));
    const hugeStats = JSON.parse((await captureRun(['stats', '--dir', hugeDir, '--json'])).stdout[0]!);
    expect(hugeStats.truncatedTraceCount).toBe(1);
    expect(hugeStats.partialTraceCount).toBe(1);
    const hugeOut = join(root, 'huge.json');
    expect((await captureRun(['export', '--dir', hugeDir, '--out', hugeOut, '--json'])).code).toBe(0);
    const hugeRec = (JSON.parse(readFileSync(hugeOut, 'utf8')) as TraceBundleV1).traces[0]!;
    expect(hugeRec.scanLimitReached).toBe(true);
    expect(hugeRec.metricsPartial).toBe(true);
    expect(hugeRec.eventsTruncated).toBe(true);
  });
});

describe('R1b-2 P0/P1/P2 regressions', () => {
  it('P0-A: distinguishes Botmux outer structural IDs from credentials inside nested JSON and tool/evidence outputs', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const outRedacted = join(root, 'redacted.json');
    const outRaw = join(root, 'raw.json');

    writeRawTrace(
      traceDir,
      '2026-12-18',
      'cred-scope',
      {
        sessionId: 'botmux-sess-001',
        cliSessionId: 'cli-sess-001',
        larkAppId: 'cli_bot001',
        chatId: 'oc_chat001',
        traceMode: 'general',
        recordedFeedbackKeys: ['fb-key-1'],
        createdAt: '2026-12-18T01:00:00.000Z',
        updatedAt: '2026-12-18T01:05:00.000Z',
        turnCount: 1,
      },
      [
        {
          type: 'turn',
          at: '2026-12-18T01:01:00.000Z',
          turnId: 'om_turn001',
          text: JSON.stringify({ sessionId: 'exampleOpaqueSessionValue', sid: 'opaqueSid999', ok: true }),
          conversationDelta: {
            messages: [
              {
                author: 'assistant',
                event: {
                  evidence: {
                    output: {
                      sessionId: 'directEvidenceSessionSecret',
                      text: JSON.stringify({ sessionId: 'nestedEvidenceSessionSecret', normalField: 'kept-prose' }),
                    },
                  },
                },
              },
            ],
          },
          tools: [{ name: 'http-fetch', callId: 'call-42', sessionId: 'toolObjectSessionSecret' }],
        },
      ],
      {
        origin: {
          schemaVersion: 1,
          kind: 'origin.json',
          larkAppId: 'cli_bot001',
          sessionId: 'botmux-sess-001',
          chatId: 'oc_chat001',
          value: [{ kind: 'trigger', messageId: 'om_root001', text: 'check health' }],
        },
      },
    );

    expect((await captureRun(['export', '--dir', traceDir, '--out', outRedacted, '--json'])).code).toBe(0);
    const rawText = readFileSync(outRedacted, 'utf8');
    for (const leaked of [
      'exampleOpaqueSessionValue',
      'opaqueSid999',
      'directEvidenceSessionSecret',
      'nestedEvidenceSessionSecret',
      'toolObjectSessionSecret',
    ]) {
      expect(rawText, leaked).not.toContain(leaked);
    }

    const bundle = JSON.parse(rawText) as TraceBundleV1;
    const rec = bundle.traces[0]!;
    // Botmux metadata & envelope structural IDs stay intact.
    expect(rec.sessionId).toBe('botmux-sess-001');
    expect(rec.meta.sessionId).toBe('botmux-sess-001');
    expect(rec.meta.cliSessionId).toBe('cli-sess-001');
    expect(rec.meta.recordedFeedbackKeys).toEqual(['fb-key-1']);
    expect(rec.origin?.sessionId).toBe('botmux-sess-001');
    // Nested JSON & tool/evidence outputs redact credentials while keeping ordinary prose and tool metadata.
    const ev = rec.events[0]!;
    expect(JSON.parse(String(ev.text))).toEqual({ sessionId: '<redacted>', sid: '<redacted>', ok: true });
    const evOutput = ((ev.conversationDelta as { messages: Array<{ event: { evidence: { output: Record<string, unknown> } } }> })
      .messages[0]!.event.evidence.output);
    expect(evOutput.sessionId).toBe('<redacted>');
    expect(JSON.parse(String(evOutput.text))).toEqual({ sessionId: '<redacted>', normalField: 'kept-prose' });
    expect(ev.tools).toEqual([{ name: 'http-fetch', callId: 'call-42', sessionId: '<redacted>' }]);

    // --no-redact remains untouched.
    expect((await captureRun(['export', '--dir', traceDir, '--out', outRaw, '--no-redact', '--json'])).code).toBe(0);
    expect(readFileSync(outRaw, 'utf8')).toContain('exampleOpaqueSessionValue');
  });

  it('P0-B: detects historical turn_redacted past the 32 MiB scan cap and across chunk boundaries even with protectedGap cleared and --no-redact', async () => {
    const root = makeTempDir();
    // 1. Real > 32 MiB file with turn_redacted after 32 MiB and protectedGap cleared in meta.json.
    const hugeDir = join(root, 'huge-prot');
    const hugeTraceDir = writeRawTrace(hugeDir, '2026-12-18', 'late-redacted', {
      sessionId: 'late-prot-1',
      larkAppId: 'cli_normal',
      chatId: 'oc_late1',
      traceMode: 'general',
      createdAt: '2026-12-18T01:00:00.000Z',
      updatedAt: '2026-12-18T02:00:00.000Z',
      turnCount: 3,
      loadedSkills: [{ name: 'hidden-protected-skill' }],
    });
    const fillerLine = JSON.stringify({ type: 'tool_call', pad: 'x'.repeat(16_000) }) + '\n';
    const fillerCopies = Math.ceil(MAX_EVENTS_SCAN_BYTES / Buffer.byteLength(fillerLine, 'utf8')) + 2;
    const tailRedacted = JSON.stringify({ type: 'turn_redacted', reason: 'protected_results' }) + '\n'
      + JSON.stringify({ type: 'turn', status: 'success', note: 'later normal turn cleared protectedGap' }) + '\n';
    writeFileSync(join(hugeTraceDir, 'events.jsonl'), fillerLine.repeat(fillerCopies) + tailRedacted);

    const outNoRedact = join(root, 'huge-no-redact.json');
    const expRes = await captureRun(['export', '--dir', hugeDir, '--out', outNoRedact, '--no-redact', '--json']);
    expect(expRes.code).toBe(0);
    expect(JSON.parse(expRes.stdout[0]!)).toMatchObject({ traceCount: 0, skippedProtected: 1 });
    expect((JSON.parse(readFileSync(outNoRedact, 'utf8')) as TraceBundleV1).traces).toEqual([]);

    const stRes = await captureRun(['stats', '--dir', hugeDir, '--json']);
    expect(stRes.code).toBe(0);
    const stData = JSON.parse(stRes.stdout[0]!);
    expect(stData.protectedTraceCount).toBe(1);
    expect(stData.topSkills).toEqual([]);

    // 2. Boundary straddle: "turn_redacted" split directly across the maxEventsScanBytes cutoff.
    const straddleDir = join(root, 'straddle-prot');
    const straddleTraceDir = writeRawTrace(straddleDir, '2026-12-18', 'straddle', {
      sessionId: 'straddle-1',
      chatId: 'oc_straddle',
      traceMode: 'general',
      createdAt: '2026-12-18T01:00:00.000Z',
      updatedAt: '2026-12-18T01:01:00.000Z',
      turnCount: 2,
    });
    const prefix = JSON.stringify({ type: 'tool_call', pad: 'a'.repeat(500) }) + '\n';
    const markerLine = '{"type":"turn_redacted","reason":"protected_results"}\n';
    const splitPoint = Buffer.byteLength(prefix, 'utf8') + '{"type":"turn_re'.length;
    writeFileSync(join(straddleTraceDir, 'events.jsonl'), prefix + markerLine);

    const outStraddle = join(root, 'straddle.json');
    const expStraddle = await captureRun(
      ['export', '--dir', straddleDir, '--out', outStraddle, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: splitPoint } },
    );
    expect(expStraddle.code).toBe(0);
    expect(JSON.parse(expStraddle.stdout[0]!)).toMatchObject({ traceCount: 0, skippedProtected: 1 });
  });

  it('P1-B: exports cleanly when chatName collides with protocol keys or skill/tool names, and filters --mode/--since before redaction', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const out = join(root, 'proto-name.json');
    const outKeepNames = join(root, 'proto-keep-names.json');

    writeRawTrace(
      traceDir,
      '2026-12-18',
      '20261218-010000-events-sess1001',
      {
        sessionId: 'proto-key-chat',
        chatId: 'oc_ev1',
        chatType: 'group',
        chatName: 'events',
        traceMode: 'general',
        createdAt: '2026-12-18T01:00:00.000Z',
        updatedAt: '2026-12-18T01:05:00.000Z',
        turnCount: 1,
        loadedSkills: [{ name: 'incident-triage', path: '/Users/dev1/skills/incident-triage/SKILL.md', sha256: 'a'.repeat(64) }],
      },
      [
        {
          type: 'turn',
          at: '2026-12-18T01:02:00.000Z',
          note: 'Group events mentioned in prose with relative path src/cli/trace-command.ts',
          toolFiles: [{ seq: 1, toolName: 'bash', file: 'tools/t-1.json' }],
          tools: [{ name: 'grep', callId: 'c1' }],
        },
      ],
    );
    // Trace whose chatName equals a loaded skill name: skill name stays intact while prose still scrubs chatName.
    writeRawTrace(
      traceDir,
      '2026-12-18',
      '20261218-010500-incident-triage-sess1002',
      {
        sessionId: 'skill-name-chat',
        chatId: 'oc_ev2',
        chatType: 'group',
        chatName: 'incident-triage',
        traceMode: 'general',
        createdAt: '2026-12-18T02:00:00.000Z',
        updatedAt: '2026-12-18T02:05:00.000Z',
        turnCount: 1,
        loadedSkills: [{ name: 'incident-triage', sha256: 'b'.repeat(64) }],
      },
      [
        {
          type: 'turn',
          at: '2026-12-18T02:01:00.000Z',
          note: 'Discussed inside incident-triage channel',
          toolFiles: [{ seq: 1, toolName: 'incident-triage' }],
        },
      ],
    );

    const res = await captureRun(['export', '--dir', traceDir, '--out', out, '--json']);
    expect(res.code).toBe(0);
    const bundle = JSON.parse(readFileSync(out, 'utf8')) as TraceBundleV1;
    expect(bundle.traceCount).toBe(2);
    const evRec = bundle.traces.find(t => t.traceId === 'proto-key-chat')!;
    expect(evRec.meta.chatName).toBeUndefined();
    expect(evRec.events[0]!.note).toBe('Group <chat> mentioned in prose with relative path src/cli/trace-command.ts');
    expect(evRec.loadedSkills).toEqual(['incident-triage']);

    const skRec = bundle.traces.find(t => t.traceId === 'skill-name-chat')!;
    expect(skRec.loadedSkills).toEqual(['incident-triage']);
    expect((skRec.meta.loadedSkills as Array<{ name: string }>)[0]!.name).toBe('incident-triage');
    expect((skRec.events[0]!.toolFiles as Array<{ toolName: string }>)[0]!.toolName).toBe('incident-triage');
    expect(skRec.events[0]!.note).toBe('Discussed inside <chat> channel');

    // --keep-names preserves chatLabel without error.
    expect((await captureRun(['export', '--dir', traceDir, '--out', outKeepNames, '--keep-names', '--json'])).code).toBe(0);
    const keepBundle = JSON.parse(readFileSync(outKeepNames, 'utf8')) as TraceBundleV1;
    expect(keepBundle.traces.find(t => t.traceId === 'proto-key-chat')!.chatLabel).toBe('events');

    // assertNoLeak still fails closed if "events" leaks as a value or non-protocol dynamic key.
    const tr = createExportRedactionBase(Buffer.alloc(32, 9), false).forTrace();
    tr.collect({ chatName: 'events' });
    expect(() => tr.assertNoLeak({ events: [], meta: {} })).not.toThrow();
    expect(() => tr.assertNoLeak({ events: [{ note: 'events' }] })).toThrow(TraceRedactionLeakError);
    expect(() => tr.assertNoLeak({ custom_events_leak: 'ok' })).toThrow(TraceRedactionLeakError);
    expect(() => tr.assertNoLeak({ events: [{ dynamicMap: { 'my events key': 'ok' } }] })).toThrow(TraceRedactionLeakError);

    // Early --mode and --since filtering skips a non-matching trace before redaction/assertNoLeak.
    const filterDir = join(root, 'early-filter');
    writeRawTrace(filterDir, '2026-12-01', 'leak-old-oncall', {
      sessionId: 'LeakFilteredPerson',
      chatId: 'oc_old',
      traceMode: 'oncall',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:01:00.000Z',
      turnCount: 1,
    }, [{ type: 'turn', senderName: 'LeakFilteredPerson' }]);
    writeRawTrace(filterDir, '2026-12-18', 'ok-new-general', {
      sessionId: 'ok-general-1',
      chatId: 'oc_new',
      traceMode: 'general',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:01:00.000Z',
      turnCount: 1,
    }, [{ type: 'turn', note: 'healthy general trace' }]);

    const outByMode = join(root, 'by-mode.json');
    expect((await captureRun(['export', '--dir', filterDir, '--out', outByMode, '--mode', 'general', '--json'])).code).toBe(0);
    expect((JSON.parse(readFileSync(outByMode, 'utf8')) as TraceBundleV1).traces.map(t => t.traceId)).toEqual(['ok-general-1']);

    const outBySince = join(root, 'by-since.json');
    expect((await captureRun(['export', '--dir', filterDir, '--out', outBySince, '--since', '2026-12-10T00:00:00Z', '--json'])).code).toBe(0);
    expect((JSON.parse(readFileSync(outBySince, 'utf8')) as TraceBundleV1).traces.map(t => t.traceId)).toEqual(['ok-general-1']);

    // Without filtering, the leaking trace still fails closed.
    const outAllFail = join(root, 'all-fail.json');
    expect((await captureRun(['export', '--dir', filterDir, '--out', outAllFail, '--json'])).code).toBe(1);
    expect(existsSync(outAllFail)).toBe(false);
  });

  it('P1-A: scans long hyphen runs linearly for PEM markers and deduplicates many colliding dynamic keys in O(N)', async () => {
    // Linear PEM detection on long hyphen runs and boundary cases.
    const longDashes = '-'.repeat(200_000) + ' separator without header';
    const t0 = performance.now();
    expect(hasPemKeyLeak(longDashes)).toBe(false);
    expect(hasPemKeyLeak('-'.repeat(200_000) + ' BEGIN NOT_A_PRIVATE_BLOCK')).toBe(false);
    expect(hasPemKeyLeak('-----BEGIN KEYBOARD-----')).toBe(false);
    expect(hasPemKeyLeak('-----BEGIN ' + 'A'.repeat(41) + 'KEY-----')).toBe(false);
    expect(hasPemKeyLeak('-----BEGIN PRIVATE KEY-----')).toBe(true);
    expect(hasPemKeyLeak('---   begin   rsa private key---')).toBe(true);
    expect(hasPemKeyLeak('-'.repeat(200_000) + 'BEGIN EC PRIVATE KEY-----')).toBe(true);
    const pemElapsedMs = performance.now() - t0;
    expect(pemElapsedMs).toBeLessThan(1000);

    // Dynamic key collision Map handles thousands of colliding keys without quadratic re-scan.
    const tr = createExportRedactionBase(Buffer.alloc(32, 3), false).forTrace();
    const manyKeys: Record<string, number> = {};
    const totalKeys = 2500;
    for (let i = 0; i < totalKeys; i += 1) {
      manyKeys[`/home/demo/dir-${i}`] = i;
    }
    const t1 = performance.now();
    const sanitized = tr.sanitizeValue(manyKeys) as Record<string, number>;
    const keyElapsedMs = performance.now() - t1;
    expect(keyElapsedMs).toBeLessThan(2000);
    const keys = Object.keys(sanitized);
    expect(keys).toHaveLength(totalKeys);
    expect(keys[0]).toBe('<workspace>');
    expect(keys[1]).toBe('<workspace>#2');
    expect(keys[totalKeys - 1]).toBe(`<workspace>#${totalKeys}`);
  });

  it('P1-C: refuses to prune hub index.jsonl or silently undercount stats when disk records exceed the Hub scan limit', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'hub');
    const makeRec = (traceId: string, createdAt: string) => ({
      traceId,
      sessionId: traceId,
      mode: 'general' as const,
      scope: 'chat' as const,
      status: 'closed',
      chatRef: 'c_1234567890ab',
      createdAt,
      updatedAt: createdAt,
      closedAt: createdAt,
      turnCount: 1,
      loadedSkills: ['triage'],
      meta: {},
      events: [],
      metrics: { toolCallCount: 1, errorCount: 0 },
    });
    const writeBundle = (name: string, traces: ReturnType<typeof makeRec>[]) => {
      const base = {
        schemaVersion: 1 as const,
        format: TRACE_BUNDLE_FORMAT,
        exportedAt: '2026-12-18T00:00:00.000Z',
        contributor: 'alice',
        redacted: true,
        traceCount: traces.length,
        traces,
      };
      const p = join(root, name);
      writeFileSync(p, JSON.stringify({
        ...base,
        sha256: computeTracesSha256(traces),
        envelopeSha256: computeBundleEnvelopeSha256(base),
      }));
      return p;
    };

    const seedBundle = writeBundle('seed.json', [
      makeRec('rec-001', '2026-12-18T01:00:00Z'),
      makeRec('rec-002', '2026-12-18T02:00:00Z'),
      makeRec('rec-003', '2026-12-18T03:00:00Z'),
      makeRec('rec-004', '2026-12-18T04:00:00Z'),
    ]);
    const nextBundle = writeBundle('next.json', [makeRec('rec-005', '2026-12-18T05:00:00Z')]);

    // Seed 4 valid records cleanly with default limits.
    expect((await captureRun(['import', '--in', seedBundle, '--dir', hubDir, '--verify', '--json'])).code).toBe(0);
    const indexPath = join(hubDir, 'index.jsonl');
    const indexBefore = readFileSync(indexPath, 'utf8');
    expect(indexBefore.trim().split('\n')).toHaveLength(4);

    // With maxHubRecords=3 (simulating >20,000 records on disk), re-import must fail and leave index.jsonl untouched.
    const impOver = await captureRun(
      ['import', '--in', nextBundle, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(impOver.code).toBe(1);
    expect(JSON.parse(impOver.stdout[0]!).error).toContain('refusing to prune index.jsonl');
    expect(readFileSync(indexPath, 'utf8')).toBe(indexBefore);
    expect(existsSync(join(hubDir, 'records', 'rec-005.json'))).toBe(false);

    // Stats must also refuse to silently undercount truncated disk records.
    const statsOver = await captureRun(
      ['stats', '--dir', hubDir, '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(statsOver.code).toBe(1);
    expect(JSON.parse(statsOver.stdout[0]!).error).toContain('exceeds scan limit');
  });

  it('P1-D: roundtrips deep nested objects through export -> import -> delete index -> rebuild using compact JSON budgets', async () => {
    expect(MAX_EXPORT_INNER_DEPTH).toBeLessThan(MAX_BUNDLE_JSON_DEPTH);
    const root = makeTempDir();
    const traceDir = join(root, 'deep-traces');

    const buildDeepObject = (levels: number): Record<string, unknown> => {
      let cur: Record<string, unknown> = { leaf: 'ok' };
      for (let i = 0; i < levels; i += 1) {
        cur = { nested: cur };
      }
      return cur;
    };

    writeRawTrace(
      traceDir,
      '2026-12-18',
      'deep-1',
      {
        sessionId: 'deep-roundtrip-1',
        chatId: 'oc_deep1',
        traceMode: 'general',
        createdAt: '2026-12-18T01:00:00.000Z',
        updatedAt: '2026-12-18T01:05:00.000Z',
        turnCount: 1,
        deepMeta: buildDeepObject(70),
      },
      [
        {
          type: 'turn',
          at: '2026-12-18T01:01:00.000Z',
          deepEvent: buildDeepObject(72),
          exactLimitEvent: buildDeepObject(MAX_EXPORT_INNER_DEPTH),
        },
      ],
    );

    for (const mode of ['redacted', 'raw'] as const) {
      const outPath = join(root, `deep-${mode}.json`);
      const hubDir = join(root, `hub-${mode}`);
      const exportArgs = mode === 'raw'
        ? ['export', '--dir', traceDir, '--out', outPath, '--no-redact', '--contributor', 'deep-tester', '--json']
        : ['export', '--dir', traceDir, '--out', outPath, '--contributor', 'deep-tester', '--json'];
      expect((await captureRun(exportArgs)).code, mode).toBe(0);

      // Exported bundle is compact JSON (single line + trailing newline, no pretty indentation bloat).
      const bundleText = readFileSync(outPath, 'utf8');
      expect(bundleText.trim().includes('\n')).toBe(false);

      // Import with --verify succeeds without hitting JSON nesting depth limit.
      const imp1 = await captureRun(['import', '--in', outPath, '--dir', hubDir, '--verify', '--json']);
      expect(imp1.code, mode).toBe(0);
      expect(JSON.parse(imp1.stdout[0]!)).toMatchObject({ ok: true, imported: 1, verified: true, envelopeVerified: true });

      // Stored hub record is also compact JSON.
      const storedRecordText = readFileSync(join(hubDir, 'records', 'deep-roundtrip-1.json'), 'utf8');
      expect(storedRecordText.trim().includes('\n')).toBe(false);

      // Delete index.jsonl and rebuild via both stats and re-import.
      unlinkSync(join(hubDir, 'index.jsonl'));
      const statsRebuilt = await captureRun(['stats', '--dir', hubDir, '--json']);
      expect(statsRebuilt.code, mode).toBe(0);
      expect(JSON.parse(statsRebuilt.stdout[0]!)).toMatchObject({ totalTraces: 1, byContributor: { 'deep-tester': 1 } });

      const imp2 = await captureRun(['import', '--in', outPath, '--dir', hubDir, '--verify', '--json']);
      expect(imp2.code, mode).toBe(0);
      const rebuiltLines = readFileSync(join(hubDir, 'index.jsonl'), 'utf8').trim().split('\n');
      expect(rebuiltLines).toHaveLength(1);
      expect(JSON.parse(rebuiltLines[0]!)).toMatchObject({ traceId: 'deep-roundtrip-1', contributor: 'deep-tester' });
    }
  });

  it('P2-A & P2-B: reports accurate protectionStatus on empty dir and missing bots.json, and redacts non-ASCII host user paths without harming prose or URLs', async () => {
    const root = makeTempDir();

    // P2-A (1): Empty trace dir must not claim protectionStatus="verified".
    const emptyTraceDir = join(root, 'empty-traces');
    mkdirSync(emptyTraceDir, { recursive: true });
    const emptyOut = join(root, 'empty.json');
    const emptyExp = await captureRun(['export', '--dir', emptyTraceDir, '--out', emptyOut, '--json']);
    expect(emptyExp.code).toBe(0);
    expect(JSON.parse(emptyExp.stdout[0]!).protectionStatus).toBe('not_applicable');
    const emptyStats = await captureRun(['stats', '--dir', emptyTraceDir, '--json']);
    expect(emptyStats.code).toBe(0);
    expect(JSON.parse(emptyStats.stdout[0]!).protectionStatus).toBe('not_applicable');

    // P2-A (2): SQLite session row protectedResults=false without bots.json must be "unverified", becoming "verified" once bots.json covers the bot.
    const traceDir = join(root, 'prot-traces');
    const dataDir = join(root, 'isolated', 'data');
    mkdirSync(dataDir, { recursive: true });
    writeRawTrace(
      traceDir,
      '2026-12-18',
      'clean-session',
      {
        sessionId: 'sess-p2a',
        larkAppId: 'cli_p2a',
        chatId: 'oc_p2a',
        traceMode: 'general',
        createdAt: '2026-12-18T01:00:00.000Z',
        updatedAt: '2026-12-18T01:01:00.000Z',
        turnCount: 1,
      },
      [
        {
          type: 'turn',
          at: '2026-12-18T01:00:30.000Z',
          // P2-B: non-ASCII /home/ and /Users/ paths alongside Chinese prose, relative path, and URL path.
          note: '代码在 /home/张三/project，文档在 /Users/王五/docs/a.ts 与 file:///home/李四/note.md，相对路径 src/cli/trace-redaction.ts，链接 https://example.com/home/docs/guide',
        },
      ],
    );
    seedPersistedSessionRows(dataDir, 'cli_p2a', {
      'sess-p2a': { sessionId: 'sess-p2a', status: 'active', protectedResults: false },
    });

    const outNoBots = join(root, 'no-bots.json');
    const expNoBots = await captureRun(['export', '--dir', traceDir, '--out', outNoBots, '--data-dir', dataDir, '--json']);
    expect(expNoBots.code).toBe(0);
    expect(JSON.parse(expNoBots.stdout[0]!).protectionStatus).toBe('unverified');
    const statsNoBots = await captureRun(['stats', '--dir', traceDir, '--data-dir', dataDir, '--json']);
    expect(statsNoBots.code).toBe(0);
    expect(JSON.parse(statsNoBots.stdout[0]!).protectionStatus).toBe('unverified');

    // Verify P2-B redaction output on the exported trace.
    const p2bBundle = JSON.parse(readFileSync(outNoBots, 'utf8')) as TraceBundleV1;
    const note = String(p2bBundle.traces[0]!.events[0]!.note);
    expect(note).not.toContain('/home/张三');
    expect(note).not.toContain('/Users/王五');
    expect(note).not.toContain('/home/李四');
    expect(note).toBe('代码在 <workspace>，文档在 <workspace> 与 <workspace>，相对路径 src/cli/trace-redaction.ts，链接 https://example.com/home/docs/guide');

    // Add bots.json covering cli_p2a -> now protectionStatus becomes "verified".
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_p2a', larkAppSecret: 'x' },
    ]));
    const outWithBots = join(root, 'with-bots.json');
    const expWithBots = await captureRun(['export', '--dir', traceDir, '--out', outWithBots, '--data-dir', dataDir, '--json']);
    expect(expWithBots.code).toBe(0);
    expect(JSON.parse(expWithBots.stdout[0]!).protectionStatus).toBe('verified');
    const statsWithBots = await captureRun(['stats', '--dir', traceDir, '--data-dir', dataDir, '--json']);
    expect(statsWithBots.code).toBe(0);
    expect(JSON.parse(statsWithBots.stdout[0]!).protectionStatus).toBe('verified');
  });
});

describe('R1b-3 boundary regressions', () => {
  it('P0-A: redacts credentials inside tool_call.input and arbitrary customPayload while preserving trusted Botmux envelope IDs', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const outRedacted = join(root, 'redacted.json');

    writeRawTrace(
      traceDir,
      '2026-12-19',
      'envelope-whitelist',
      {
        sessionId: 'botmux-env-001',
        cliSessionId: 'cli-env-001',
        larkAppId: 'cli_env001',
        chatId: 'oc_env001',
        traceMode: 'general',
        threadFollowup: { phase: 'done', messageKeys: ['msg-key-1'] },
        createdAt: '2026-12-19T01:00:00.000Z',
        updatedAt: '2026-12-19T01:05:00.000Z',
        turnCount: 2,
      },
      [
        {
          type: 'tool_call',
          at: '2026-12-19T01:01:00.000Z',
          sessionId: 'botmux-env-001',
          turnId: 'om_turn_env1',
          callId: 'call-env-001',
          input: {
            sessionId: 'exampleOpaqueSessionValue',
            nested: { sessionId: 'deepInputSessionSecret' },
            query: 'keep normal prose',
          },
          customPayload: {
            sessionId: 'unlistedCustomSessionSecret',
            note: 'keep custom prose',
          },
        },
        {
          type: 'turn',
          at: '2026-12-19T01:02:00.000Z',
          turnId: 'om_turn_env2',
          senderOpenId: 'ou_env_sender1',
          toolFiles: [{ seq: 1, callId: 'call-env-001', toolName: 'http-fetch', file: 'tools/t-001.json', truncated: false }],
        },
      ],
      {
        origin: {
          schemaVersion: 1,
          kind: 'origin.json',
          larkAppId: 'cli_env001',
          sessionId: 'botmux-env-001',
          chatId: 'oc_env001',
          senderOpenId: 'ou_env_sender1',
          value: [{ kind: 'trigger', messageId: 'om_trigger_env1', text: 'check status' }],
        },
      },
    );

    expect((await captureRun(['export', '--dir', traceDir, '--out', outRedacted, '--json'])).code).toBe(0);
    const rawText = readFileSync(outRedacted, 'utf8');
    expect(rawText).not.toContain('exampleOpaqueSessionValue');
    expect(rawText).not.toContain('deepInputSessionSecret');
    expect(rawText).not.toContain('unlistedCustomSessionSecret');

    const bundle = JSON.parse(rawText) as TraceBundleV1;
    const rec = bundle.traces[0]!;
    expect(rec.meta.sessionId).toBe('botmux-env-001');
    expect((rec.meta.threadFollowup as { messageKeys: string[] }).messageKeys).toEqual(['msg-key-1']);
    expect(rec.origin?.sessionId).toBe('botmux-env-001');
    expect(String(rec.origin?.chatId)).toMatch(/^c_[a-f0-9]{12}$/);
    expect(String(rec.origin?.senderOpenId)).toMatch(/^u_[a-f0-9]{12}$/);

    const toolEv = rec.events[0]!;
    expect(toolEv.sessionId).toBe('botmux-env-001');
    expect(toolEv.callId).toBe('call-env-001');
    expect(String(toolEv.turnId)).toMatch(/^m_[a-f0-9]{12}$/);
    expect(toolEv.input).toEqual({
      sessionId: '<redacted>',
      nested: { sessionId: '<redacted>' },
      query: 'keep normal prose',
    });
    expect(toolEv.customPayload).toEqual({
      sessionId: '<redacted>',
      note: 'keep custom prose',
    });

    const turnEv = rec.events[1]!;
    expect(turnEv.toolFiles).toEqual([
      { seq: 1, callId: 'call-env-001', toolName: 'http-fetch', file: 'tools/t-001.json', truncated: false },
    ]);
  });

  it('P1-B: does not misclassify normal post-limit events mentioning turn_redacted in prose or escaped strings as protected', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const dir = writeRawTrace(traceDir, '2026-12-19', 'note-mentions-turn-redacted', {
      sessionId: 'normal-note-1',
      chatId: 'oc_note1',
      traceMode: 'general',
      createdAt: '2026-12-19T01:00:00.000Z',
      updatedAt: '2026-12-19T01:05:00.000Z',
      turnCount: 2,
    });
    const firstLine = JSON.stringify({ type: 'turn', pad: 'a'.repeat(512) }) + '\n';
    const postLimitLines = [
      JSON.stringify({ type: 'turn', note: 'turn_redacted' }),
      JSON.stringify({ type: 'turn', note: 'example {"type":"turn_redacted"} inside escaped string' }),
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'events.jsonl'), firstLine + postLimitLines);
    const scanCap = Buffer.byteLength(firstLine, 'utf8');

    const outDefault = join(root, 'default.json');
    const expDefault = await captureRun(
      ['export', '--dir', traceDir, '--out', outDefault, '--json'],
      { limits: { maxEventsScanBytes: scanCap } },
    );
    expect(expDefault.code).toBe(0);
    expect(JSON.parse(expDefault.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });
    expect((JSON.parse(readFileSync(outDefault, 'utf8')) as TraceBundleV1).traces[0]!.scanLimitReached).toBe(true);

    const outNoRedact = join(root, 'no-redact.json');
    const expNoRedact = await captureRun(
      ['export', '--dir', traceDir, '--out', outNoRedact, '--no-redact', '--json'],
      { limits: { maxEventsScanBytes: scanCap } },
    );
    expect(expNoRedact.code).toBe(0);
    expect(JSON.parse(expNoRedact.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });
  });

  it('P1-B: detects "type":"turn_redacted" straddling 64 KiB chunk boundaries inside an oversized (>256 KiB) skipped line', async () => {
    const root = makeTempDir();
    const chunkBytes = 64 * 1024;
    // Test both the transition into skippingLine (5 * 64 KiB) and a later chunk boundary inside skippingLine (6 * 64 KiB).
    for (const [label, boundaryOffset, marker] of [
      ['transition-boundary', 5 * chunkBytes, '"type":"turn_redacted"'],
      ['skipping-chunk-boundary', 6 * chunkBytes, '"type" : \t"turn_redacted"'],
    ] as const) {
      const traceDir = join(root, `oversized-${label}`);
      const dir = writeRawTrace(traceDir, '2026-12-19', `oversized-${label}`, {
        sessionId: `oversized-${label}`,
        chatId: 'oc_over1',
        traceMode: 'general',
        createdAt: '2026-12-19T01:00:00.000Z',
        updatedAt: '2026-12-19T01:05:00.000Z',
        turnCount: 1,
      });
      const head = '{"pad":"';
      const splitOffsetInMarker = Math.floor(marker.length / 2);
      const padLen = boundaryOffset - Buffer.byteLength(head + '",', 'utf8') - splitOffsetInMarker;
      const line = `${head}${'p'.repeat(padLen)}",${marker},"tail":"${'z'.repeat(1024)}"}\n`;
      expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(256 * 1024);
      writeFileSync(join(dir, 'events.jsonl'), line);

      const outPath = join(root, `out-${label}.json`);
      const exp = await captureRun(['export', '--dir', traceDir, '--out', outPath, '--no-redact', '--json']);
      expect(exp.code, label).toBe(0);
      expect(JSON.parse(exp.stdout[0]!), label).toMatchObject({ traceCount: 0, skippedProtected: 1 });
    }
  });

  it('P1-C: rejects importing record maxHubRecords + 1 without modifying disk or index.jsonl, while still allowing existing ID re-import', async () => {
    const root = makeTempDir();
    const hubDir = join(root, 'hub');
    const makeRec = (traceId: string, createdAt: string) => ({
      traceId,
      sessionId: traceId,
      mode: 'general' as const,
      scope: 'chat' as const,
      status: 'closed',
      chatRef: 'c_1234567890ab',
      createdAt,
      updatedAt: createdAt,
      closedAt: createdAt,
      turnCount: 1,
      loadedSkills: ['triage'],
      meta: {},
      events: [],
      metrics: { toolCallCount: 1, errorCount: 0 },
    });
    const writeBundle = (name: string, traces: ReturnType<typeof makeRec>[]) => {
      const base = {
        schemaVersion: 1 as const,
        format: TRACE_BUNDLE_FORMAT,
        exportedAt: '2026-12-19T00:00:00.000Z',
        contributor: 'alice',
        redacted: true,
        traceCount: traces.length,
        traces,
      };
      const p = join(root, name);
      writeFileSync(p, JSON.stringify({
        ...base,
        sha256: computeTracesSha256(traces),
        envelopeSha256: computeBundleEnvelopeSha256(base),
      }));
      return p;
    };

    const seedBundle = writeBundle('seed-3.json', [
      makeRec('cap-001', '2026-12-19T01:00:00Z'),
      makeRec('cap-002', '2026-12-19T02:00:00Z'),
      makeRec('cap-003', '2026-12-19T03:00:00Z'),
    ]);
    const overflowBundle = writeBundle('new-4.json', [makeRec('cap-004', '2026-12-19T04:00:00Z')]);
    const existingBundle = writeBundle('existing-1.json', [makeRec('cap-001', '2026-12-19T01:00:00Z')]);

    // Fill Hub to exact capacity (maxHubRecords = 3).
    const impSeed = await captureRun(
      ['import', '--in', seedBundle, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(impSeed.code).toBe(0);
    expect(JSON.parse(impSeed.stdout[0]!)).toMatchObject({ ok: true, imported: 3, skipped: 0 });

    const indexPath = join(hubDir, 'index.jsonl');
    const recordsDir = join(hubDir, 'records');
    const indexBefore = readFileSync(indexPath, 'utf8');
    const diskRecordsBefore = readdirSync(recordsDir).filter(f => f.endsWith('.json')).sort();
    expect(diskRecordsBefore).toEqual(['cap-001.json', 'cap-002.json', 'cap-003.json']);

    // Importing a new ID (4th record) must fail cleanly without writing cap-004.json or changing index.jsonl.
    const impOverflow = await captureRun(
      ['import', '--in', overflowBundle, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(impOverflow.code).toBe(1);
    expect(JSON.parse(impOverflow.stdout[0]!).error).toContain('would exceed scan limit (3)');
    expect(readFileSync(indexPath, 'utf8')).toBe(indexBefore);
    expect(readdirSync(recordsDir).filter(f => f.endsWith('.json')).sort()).toEqual(diskRecordsBefore);

    // Re-importing an already-existing ID at capacity still succeeds, and stats remains readable.
    const impExisting = await captureRun(
      ['import', '--in', existingBundle, '--dir', hubDir, '--verify', '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(impExisting.code).toBe(0);
    expect(JSON.parse(impExisting.stdout[0]!)).toMatchObject({ ok: true, imported: 0, skipped: 1 });
    expect(readFileSync(indexPath, 'utf8')).toBe(indexBefore);

    const statsAtCap = await captureRun(
      ['stats', '--dir', hubDir, '--json'],
      { limits: { maxHubRecords: 3 } },
    );
    expect(statsAtCap.code).toBe(0);
    expect(JSON.parse(statsAtCap.stdout[0]!)).toMatchObject({ ok: true, totalTraces: 3 });
  });
});

describe('independent review safety regressions', () => {
  it('detects protected markers with legal whitespace, malformed JSON and arbitrary chunk-spanning whitespace', async () => {
    const root = makeTempDir();
    const runCase = async (
      name: string,
      lines: string[],
      limits?: TraceCommandRunOptions['limits'],
    ) => {
      const traceRoot = join(root, name);
      const dir = writeRawTrace(traceRoot, '2026-12-19', 'case', {
        sessionId: `${name}-session`, chatId: `oc_${name}`, traceMode: 'general',
        createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 2,
      });
      writeFileSync(join(dir, 'events.jsonl'), lines.join('\n') + '\n');
      const out = join(root, `${name}.json`);
      const result = await captureRun(['export', '--dir', traceRoot, '--out', out, '--no-redact', '--json'], { limits });
      expect(result.code, name).toBe(0);
      expect(JSON.parse(result.stdout[0]!), name).toMatchObject({ traceCount: 0, skippedProtected: 1 });
      expect(readFileSync(out, 'utf8'), name).not.toContain(`sensitive-${name}`);
    };

    const sensitive = (name: string) => JSON.stringify({ type: 'turn', note: `sensitive-${name}` });
    await runCase('oversized-whitespace', [
      sensitive('oversized-whitespace'),
      `{"type"${' '.repeat(9)}:${' '.repeat(9)}"turn_redacted","reason":"protected_results","pad":"${'x'.repeat(270 * 1024)}"}`,
    ]);
    await runCase('malformed-marker', [
      '{"type":"turn_redacted","reason":"protected_results",}',
      sensitive('malformed-marker'),
    ]);

    const prefix = sensitive('long-whitespace-tail');
    await runCase('long-whitespace-tail', [
      prefix,
      `{"type"${' '.repeat(70 * 1024)}:\t"turn_redacted","reason":"protected_results"}`,
    ], { maxEventsScanBytes: Buffer.byteLength(prefix) + 1 });

    const unicodeMarker = String.raw`{"\u0074ype":"turn\u005fredacted","reason":"protected_results"}`;
    expect(JSON.parse(unicodeMarker).type).toBe('turn_redacted');
    const unicodePrefix = sensitive('unicode-tail');
    await runCase('unicode-tail', [unicodePrefix, unicodeMarker], {
      maxEventsScanBytes: Buffer.byteLength(unicodePrefix) + 1,
    });
    await runCase('malformed-unicode-marker', [
      sensitive('malformed-unicode-marker'),
      String.raw`{"\u0074ype":"turn\u005fredacted","reason":"protected_results",}`,
    ]);
    await runCase('semantic-parse-overflow', [
      sensitive('semantic-parse-overflow'),
      JSON.stringify({ type: 'turn', pad: 'x'.repeat(2 * 1024 * 1024) }),
    ]);
  });

  it('preserves valid nested marker-shaped payloads and explicit non-protection reasons', async () => {
    const root = makeTempDir();
    const traceRoot = join(root, 'traces');
    writeRawTrace(traceRoot, '2026-12-19', 'valid-semantics', {
      sessionId: 'valid-semantics', chatId: 'oc_valid', traceMode: 'general',
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 3,
    }, [
      { type: 'turn', note: 'ordinary business payload', payload: { type: 'turn_redacted', reason: 'protected_results' } },
      { type: 'turn_redacted', reason: 'user_suppressed', note: 'explicitly not protected_results' },
      { type: 'turn', note: 'documented example {"type":"turn_redacted"} remains prose' },
    ]);
    const out = join(root, 'valid.json');
    const result = await captureRun(['export', '--dir', traceRoot, '--out', out, '--no-redact', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout[0]!)).toMatchObject({ traceCount: 1, skippedProtected: 0 });
    const bundle = JSON.parse(readFileSync(out, 'utf8')) as TraceBundleV1;
    expect(bundle.traces[0]!.events).toHaveLength(3);
    expect(bundle.traces[0]!.events[0]).toMatchObject({ note: 'ordinary business payload' });
    expect(bundle.traces[0]!.events[1]).toMatchObject({ reason: 'user_suppressed' });
  });

  it('fails closed on identity collection overflow and redacts trace-local workspace prefixes', async () => {
    const root = makeTempDir();
    const names = Array.from({ length: 513 }, (_, i) => `Person${String(i).padStart(3, '0')}`);
    const manyRoot = join(root, 'many-names');
    writeRawTrace(manyRoot, '2026-12-19', 'many', {
      sessionId: 'many-names', chatId: 'oc_many', traceMode: 'general',
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 513,
    }, names.map((senderName, i) => ({
      type: 'turn', senderName, note: i === 512 ? `private attribution to ${senderName}` : `message from ${senderName}`,
    })));
    const manyOut = join(root, 'many-names.json');
    const many = await captureRun(['export', '--dir', manyRoot, '--out', manyOut, '--json']);
    expect(many.code).toBe(1);
    expect(JSON.parse(many.stdout[0]!).error).toContain('redaction leak check failed');
    expect(many.stdout[0]).not.toContain('Person512');
    expect(existsSync(manyOut)).toBe(false);

    const withinRoot = join(root, 'within-name-budget');
    writeRawTrace(withinRoot, '2026-12-19', 'within', {
      sessionId: 'within-name-budget', chatId: 'oc_within', traceMode: 'general',
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 512,
    }, names.slice(0, 512).map(senderName => ({ type: 'turn', senderName })));
    expect((await captureRun([
      'export', '--dir', withinRoot, '--out', join(root, 'within.json'), '--json',
    ])).code).toBe(0);

    const arrayRoot = join(root, 'array-overflow');
    const arrayNames = Array.from({ length: 65 }, (_, i) => `ArrayPerson${String(i).padStart(3, '0')}`);
    writeRawTrace(arrayRoot, '2026-12-19', 'array', {
      sessionId: 'array-overflow', chatId: 'oc_array', traceMode: 'general',
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 1,
    }, [{ type: 'turn', text: `truncated prose {"from_user":[${arrayNames.map(name => JSON.stringify(name)).join(',')}` }]);
    const arrayOut = join(root, 'array.json');
    const arrayResult = await captureRun(['export', '--dir', arrayRoot, '--out', arrayOut, '--json']);
    expect(arrayResult.code).toBe(1);
    expect(arrayResult.stdout[0]).not.toContain('ArrayPerson064');
    expect(existsSync(arrayOut)).toBe(false);

    const oversizeRoot = join(root, 'oversize-array');
    const oversizeNames = Array.from({ length: 65 }, (_, i) => `OversizePerson${String(i).padStart(3, '0')}`);
    const oversizeText = `truncated prose {"from_user":[${oversizeNames.map(name => JSON.stringify(name)).join(',')}],"pad":"${'x'.repeat(512 * 1024)}`;
    writeRawTrace(oversizeRoot, '2026-12-19', 'oversize', {
      sessionId: 'oversize-array', chatId: 'oc_oversize', traceMode: 'general', customText: oversizeText,
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 1,
    });
    const oversizeOut = join(root, 'oversize.json');
    const oversizeResult = await captureRun(['export', '--dir', oversizeRoot, '--out', oversizeOut, '--json']);
    expect(oversizeResult.code).toBe(1);
    expect(oversizeResult.stdout[0]).not.toContain('OversizePerson064');
    expect(existsSync(oversizeOut)).toBe(false);

    const workspace = '/data00/worktrees/acme/private-repo';
    for (const [label, workingDir] of [['plain', workspace], ['file-url', `file://${workspace}`]] as const) {
      const pathRoot = join(root, `workspace-path-${label}`);
      writeRawTrace(pathRoot, '2026-12-19', 'path', {
        sessionId: `workspace-path-${label}`, chatId: `oc_path_${label}`, traceMode: 'general', workingDir,
        createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:01.000Z', turnCount: 1,
      }, [{ type: 'turn', note: `inside=${workspace}/file.ts url=file://${workspace}/file.ts sibling=${workspace}-other/b.ts` }]);
      const pathOut = join(root, `path-${label}.json`);
      expect((await captureRun(['export', '--dir', pathRoot, '--out', pathOut, '--json'])).code).toBe(0);
      const pathRecord = (JSON.parse(readFileSync(pathOut, 'utf8')) as TraceBundleV1).traces[0]!;
      expect(pathRecord.meta.workingDir).toBe('<workspace>');
      expect(pathRecord.events[0]!.note).toBe(
        `inside=<workspace> url=<workspace> sibling=${workspace}-other/b.ts`,
      );
      expect(readFileSync(pathOut, 'utf8')).toContain(`${workspace}-other/b.ts`);
    }
  });

  it('rejects terminal controls at import and neutralizes legacy index output', async () => {
    const root = makeTempDir();
    const esc = String.fromCharCode(27);
    const bel = String.fromCharCode(7);
    const record = {
      traceId: 'terminal-control', sessionId: 'terminal-control', mode: 'general' as const, scope: 'chat' as const,
      status: `closed${esc}]52;c;probe${bel}`, chatRef: 'c_1234567890ab',
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T00:00:00.000Z',
      turnCount: 1, loadedSkills: [], meta: {}, events: [], metrics: { toolCallCount: 0, errorCount: 0 },
    };
    const base = {
      schemaVersion: 1 as const, format: TRACE_BUNDLE_FORMAT, exportedAt: '2026-12-19T00:00:00.000Z',
      contributor: 'team', redacted: true, traceCount: 1, traces: [record],
    };
    const input = join(root, 'control.json');
    writeFileSync(input, JSON.stringify({
      ...base, sha256: computeTracesSha256([record]), envelopeSha256: computeBundleEnvelopeSha256(base),
    }));
    const hub = join(root, 'hub');
    expect((await captureRun(['import', '--in', input, '--dir', hub, '--verify', '--json'])).code).toBe(1);
    expect(existsSync(join(hub, 'records', 'terminal-control.json'))).toBe(false);

    // Pre-existing hubs predate import validation; text output must still be inert.
    const legacyHub = join(root, 'legacy-hub');
    mkdirSync(legacyHub, { recursive: true });
    writeFileSync(join(legacyHub, 'index.jsonl'), JSON.stringify({ ...record, contributor: 'legacy' }) + '\n');
    const stats = await captureRun(['stats', '--dir', legacyHub]);
    expect(stats.code).toBe(0);
    expect(stats.stdout[0]).not.toContain(esc);
    expect(stats.stdout[0]).not.toContain(bel);
    expect(stats.stdout[0]).toContain('invalid=1');
  });

  it('rejects incomplete export and stats above the trace discovery budget but allows exact capacity', async () => {
    const root = makeTempDir();
    const traceRoot = join(root, 'traces');
    for (let i = 0; i < 3; i += 1) {
      writeRawTrace(traceRoot, '2026-12-19', `trace-${i}`, {
        sessionId: `trace-${i}`, chatId: `oc_${i}`, traceMode: 'general',
        createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z', turnCount: 0,
      });
    }
    const out = join(root, 'limited.json');
    const limited = { maxTraceScan: 2 };
    expect((await captureRun(['export', '--dir', traceRoot, '--out', out, '--json'], { limits: limited })).code).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect((await captureRun(['stats', '--dir', traceRoot, '--json'], { limits: limited })).code).toBe(1);

    const exact = { maxTraceScan: 3 };
    const exactOut = join(root, 'exact.json');
    const exported = await captureRun(['export', '--dir', traceRoot, '--out', exactOut, '--json'], { limits: exact });
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.stdout[0]!).traceCount).toBe(3);
    const stats = await captureRun(['stats', '--dir', traceRoot, '--json'], { limits: exact });
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout[0]!).totalTraces).toBe(3);
  });
});
