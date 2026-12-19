import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distillCase } from '../eval/distiller.js';
import {
  canonicalJson,
  scrubValue,
  SecurityError,
  sha256Hex,
} from '../src/security.js';
import {
  exportTraceBundle,
  isProtectedTraceRecord,
  loadAllTraces,
  redactTraceRecord,
  scanIncrementalTraces,
  verifyAndImportTraceBundle,
} from '../src/traces.js';
import type { ExportedTraceRecord, TraceBundleV1 } from '../src/types.js';

function makeTrace(overrides: Partial<ExportedTraceRecord> & { traceId: string }): ExportedTraceRecord {
  return {
    sessionId: overrides.traceId,
    mode: 'oncall',
    scope: 'thread',
    status: 'closed',
    chatRef: 'c_000000000001',
    createdAt: '2026-12-19T01:00:00.000Z',
    updatedAt: '2026-12-19T01:10:00.000Z',
    closedAt: '2026-12-19T01:10:00.000Z',
    turnCount: 2,
    loadedSkills: ['deployment-triage'],
    meta: {},
    origin: null,
    summary: { signal: 'deploy failed', conclusion: 'Inspect the deploy log.' },
    events: [],
    metrics: { toolCallCount: 1, errorCount: 0 },
    ...overrides,
  };
}

function makeBundle(traces: ExportedTraceRecord[]): TraceBundleV1 {
  const body = {
    schemaVersion: 1 as const,
    format: 'botmux-trace-bundle' as const,
    exportedAt: '2026-12-19T02:00:00.000Z',
    contributor: 'tester',
    redacted: false,
    traceCount: traces.length,
    traces,
  };
  return {
    ...body,
    sha256: sha256Hex(canonicalJson(traces)),
    envelopeSha256: sha256Hex(canonicalJson(body)),
  };
}

function writeHubRecord(hubDir: string, trace: ExportedTraceRecord): void {
  const recordsDir = join(hubDir, 'records');
  mkdirSync(recordsDir, { recursive: true });
  writeFileSync(join(recordsDir, `${trace.traceId}.json`), JSON.stringify(trace));
}

function writeRawTrace(root: string, trace: ExportedTraceRecord): void {
  const dir = join(root, trace.traceId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    sessionId: trace.sessionId,
    mode: trace.mode,
    scope: trace.scope,
    status: trace.status,
    chatId: trace.chatRef,
    createdAt: trace.createdAt,
    updatedAt: trace.updatedAt,
    closedAt: trace.closedAt,
    turnCount: trace.turnCount,
    loadedSkills: trace.loadedSkills,
  }));
  if (trace.summary) writeFileSync(join(dir, 'summary.json'), JSON.stringify(trace.summary));
  if (trace.origin) writeFileSync(join(dir, 'origin.json'), JSON.stringify(trace.origin));
  writeFileSync(join(dir, 'events.jsonl'), `${trace.events.map((event) => JSON.stringify(event)).join('\n')}\n`);
}

describe('trace redaction fail-closed boundaries', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-redaction-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('redacts generic token keys through import and re-export without erasing token counters', () => {
    const secret = ['synthetic', 'Token', 'Value', '918273645'].join('-');
    const tokenKeys = [
      'token', 'authToken', 'refreshToken', 'x-api-token', 'idToken', 'myCustomToken', 'accessToken', 'sessionToken',
      'tokenValue', 'tokenString', 'tokens', 'access_tokens', 'myToken2',
    ];
    const counters = {
      maxToken: 400,
      max_token: 450,
      'max-token': 475,
      max_tokens: 500,
      maxTokens: 600,
      inputToken: 10,
      input_token: 11,
      'input-token': 9,
      inputTokens: 12,
      outputToken: 7,
      output_token: 6,
      outputTokens: 8,
      promptToken: 5,
      prompt_token: 4,
      completionToken: 3,
      completion_token: 2,
      totalToken: 21,
      total_token: 22,
      totalTokens: 23,
      tokens: 20,
      tokenCount: 20,
      feature_key: 'checkout_v2',
    };

    const direct = scrubValue({
      credentials: Object.fromEntries(tokenKeys.map((key) => [key, secret])),
      nestedJson: JSON.stringify({ refreshToken: secret }),
      ...counters,
    }, { redactNestedJson: true });
    expect(JSON.stringify(direct)).not.toContain(secret);
    expect(direct).toMatchObject(counters);

    const trace = makeTrace({
      traceId: 'token-round-trip',
      meta: {
        credentials: Object.fromEntries(tokenKeys.map((key) => [key, secret])),
        ...counters,
      },
      events: [{
        type: 'tool_call',
        tool: 'deploy',
        arguments: { authToken: secret, note: 'ordinary deploy context' },
        nestedJson: JSON.stringify({ idToken: secret }),
      }],
    });
    const hubDir = join(tmp, 'token-hub');
    const imported = verifyAndImportTraceBundle({ bundle: makeBundle([trace]), hubDir, salt: 'import-salt' });
    expect(imported.imported).toBe(1);

    const stored = readFileSync(join(hubDir, 'records', 'token-round-trip.json'), 'utf8');
    expect(stored).not.toContain(secret);
    expect(stored).toContain('ordinary deploy context');
    expect(JSON.parse(stored).meta).toMatchObject(counters);

    const exported = exportTraceBundle({ traceDirs: [], traceHubDir: hubDir, salt: 'export-salt' });
    expect(JSON.stringify(exported)).not.toContain(secret);
    expect(exported.traces[0]?.meta).toMatchObject(counters);
  });

  it('redacts common person-name fields and every discovered name in prose', () => {
    const names = [
      'AliceZephyr', 'BobQuill', 'CarolVane', 'DaveRook', 'ErinMoss', 'FrankWren', 'GracePine', 'HeidiStone',
    ];
    const trace = makeTrace({
      traceId: 'identity-fields',
      events: [{
        type: 'message',
        fullName: names[0],
        full_name: names[1],
        givenName: names[2],
        firstName: names[3],
        familyName: names[4],
        lastName: names[5],
        profile: { name: names[6] },
        person: { name: names[7] },
        text: `${names.join(', ')} joined the review; deployment-triage remained available`,
      }],
    });

    const redacted = redactTraceRecord(trace, { salt: 'name-salt' });
    const serialized = JSON.stringify(redacted);
    for (const name of names) expect(serialized).not.toContain(name);
    expect(serialized).toContain('deployment-triage');

    const kept = redactTraceRecord(trace, { salt: 'name-salt', keepNames: true });
    expect(JSON.stringify(kept)).toContain(names[0]!);
  });

  it('does not let the identity collection cap turn into partial redaction', () => {
    const names = Array.from({ length: 90 }, (_, i) => `CapName${String(i).padStart(3, '0')}`);
    const trace = makeTrace({
      traceId: 'many-names',
      events: [{
        type: 'message',
        participants: names.map((realName) => ({ realName })),
        text: names.map((name) => `${name} attended`).join('; '),
      }],
    });
    const serialized = JSON.stringify(redactTraceRecord(trace, { salt: 'name-salt' }));
    for (const name of names) expect(serialized).not.toContain(name);

    const overflowNames = Array.from({ length: 600 }, (_, i) => `OverflowName${String(i).padStart(4, '0')}`);
    const overflow = makeTrace({
      traceId: 'name-overflow',
      events: [{ type: 'message', participants: overflowNames.map((realName) => ({ realName })) }],
    });
    let caught: unknown;
    try {
      redactTraceRecord(overflow, { salt: 'name-salt' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SecurityError);
    expect((caught as SecurityError).code).toBe('identity_name_limit');

    const overflowHub = join(tmp, 'overflow-hub');
    let importError: unknown;
    try {
      verifyAndImportTraceBundle({
        bundle: makeBundle([makeTrace({ traceId: 'clean-before-overflow' }), overflow]),
        hubDir: overflowHub,
        salt: 'import-salt',
      });
    } catch (error) {
      importError = error;
    }
    expect(importError).toBeInstanceOf(SecurityError);
    expect((importError as SecurityError).code).toBe('identity_name_limit');
    expect(existsSync(overflowHub)).toBe(false);
  });

  it('isolates per-record redaction failures in lists and scans while keeping export strict', () => {
    const overflowEvents = (traceId: string) => [{
      type: 'message',
      participants: Array.from({ length: 600 }, (_, i) => ({ realName: `${traceId}-Name${i}` })),
    }];
    const rawRoot = join(tmp, 'list-raw');
    const hubDir = join(tmp, 'list-hub');
    writeRawTrace(rawRoot, makeTrace({ traceId: 'raw-clean' }));
    writeRawTrace(rawRoot, makeTrace({ traceId: 'raw-overflow', events: overflowEvents('raw-overflow') }));
    writeHubRecord(hubDir, makeTrace({ traceId: 'hub-clean' }));
    writeHubRecord(hubDir, makeTrace({ traceId: 'hub-overflow', events: overflowEvents('hub-overflow') }));

    const loaded = loadAllTraces({ traceDirs: [rawRoot], traceHubDir: hubDir, salt: 's' });
    expect(loaded.map((trace) => trace.traceId).sort()).toEqual(['hub-clean', 'raw-clean']);

    const scan1 = scanIncrementalTraces({ traceDirs: [rawRoot], traceHubDir: hubDir, cursor: {}, salt: 's' });
    expect(scan1.newTraces.map((trace) => trace.traceId).sort()).toEqual(['hub-clean', 'raw-clean']);
    expect(scan1.scannedCount).toBe(2);
    expect(Object.keys(scan1.nextCursor)).toHaveLength(2);
    const scan2 = scanIncrementalTraces({
      traceDirs: [rawRoot],
      traceHubDir: hubDir,
      cursor: scan1.nextCursor,
      salt: 's',
    });
    expect(scan2.newTraces).toEqual([]);

    expect(() => exportTraceBundle({ traceDirs: [rawRoot], traceHubDir: hubDir, salt: 's' }))
      .toThrow(/complete redaction|identity_name_limit/i);
  });

  it('checks raw hub records for late deep markers before display truncation', () => {
    const hubDir = join(tmp, 'late-marker-hub');
    const late = makeTrace({
      traceId: 'hub-late-marker',
      events: [
        ...Array.from({ length: 200 }, (_, i) => ({ type: 'message', text: `visible event ${i}` })),
        { type: 'tool_result', payload: { nested: { type: 'turn_redacted' } } },
      ],
    });
    expect(isProtectedTraceRecord(late)).toBe(true);
    writeHubRecord(hubDir, late);
    writeHubRecord(hubDir, makeTrace({ traceId: 'hub-clean-control' }));

    const loaded = loadAllTraces({ traceDirs: [], traceHubDir: hubDir, salt: 's' });
    expect(loaded.map((trace) => trace.traceId)).toEqual(['hub-clean-control']);

    const withProtected = loadAllTraces({
      traceDirs: [], traceHubDir: hubDir, salt: 's', includeProtected: true,
    });
    const protectedLate = withProtected.find((trace) => trace.traceId === 'hub-late-marker');
    expect(protectedLate?.meta.protected).toBe(true);
    expect(protectedLate?.events).toHaveLength(200);

    const scan1 = scanIncrementalTraces({ traceDirs: [], traceHubDir: hubDir, cursor: {}, salt: 's' });
    expect(scan1.newTraces.map((trace) => trace.traceId)).toEqual(['hub-clean-control']);
    const scan2 = scanIncrementalTraces({
      traceDirs: [], traceHubDir: hubDir, cursor: scan1.nextCursor, salt: 's',
    });
    expect(scan2.newTraces).toEqual([]);

    const exported = exportTraceBundle({ traceDirs: [], traceHubDir: hubDir, salt: 's' });
    expect(exported.traces.map((trace) => trace.traceId)).toEqual(['hub-clean-control']);
    expect(JSON.stringify(exported)).not.toContain('visible event 199');
  });

  it('detects structured protection markers at any depth without matching prose examples', () => {
    const protectedRecords = [
      { events: [{ type: 'tool_result', payload: { nested: { type: 'turn_redacted' } } }] },
      { summary: { value: { type: 'turn_redacted' } } },
      { origin: { signals: [{ kind: 'turn_redacted' }] } },
      { meta: { nested: [{ kind: 'turn_redacted' }] } },
      { events: [{ type: 'tool_result', protected: true }] },
    ];
    for (const record of protectedRecords) expect(isProtectedTraceRecord(record)).toBe(true);

    expect(isProtectedTraceRecord({
      events: [{ type: 'message', text: '{"type":"turn_redacted"} is only a quoted example' }],
      summary: { signal: 'turn_redacted is discussed as prose' },
    })).toBe(false);

    const cyclic: Record<string, unknown> = { events: [] };
    cyclic.self = cyclic;
    expect(isProtectedTraceRecord(cyclic)).toBe(false);

    let beyondParserDepth: Record<string, unknown> = {};
    for (let i = 0; i < 70; i += 1) beyondParserDepth = { nested: beyondParserDepth };
    expect(isProtectedTraceRecord({ events: [beyondParserDepth] })).toBe(true);
  });

  it('skips deep-marker bundles and rejects them in the distiller', () => {
    const traces = [
      makeTrace({
        traceId: 'deep-event',
        events: [{ type: 'tool_result', payload: { nested: { type: 'turn_redacted' } } }],
      }),
      makeTrace({ traceId: 'deep-summary', summary: { value: { type: 'turn_redacted' } } }),
      makeTrace({ traceId: 'deep-origin', origin: { signals: [{ kind: 'turn_redacted' }] } }),
    ];
    for (const trace of traces) {
      expect(() => distillCase(trace)).toThrow(/protected|restricted/i);
    }

    const hubDir = join(tmp, 'protected-hub');
    const clean = makeTrace({
      traceId: 'clean-control',
      events: [{ type: 'message', text: '{"type":"turn_redacted"} is a quoted example' }],
    });
    const result = verifyAndImportTraceBundle({ bundle: makeBundle([...traces, clean]), hubDir, salt: 'import-salt' });
    expect(result).toMatchObject({ imported: 1, skipped: traces.length, total: 1 });
    const recordsDir = join(hubDir, 'records');
    expect(existsSync(recordsDir)).toBe(true);
    expect(readdirSync(recordsDir).filter((name) => name.endsWith('.json'))).toEqual(['clean-control.json']);
  });
});
