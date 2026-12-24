import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { extractTextDiagnostics, lastLogIdInText, DIAGNOSTIC_TEXT_SCAN_LIMIT } from '../src/core/bytedcli-diagnostic-text.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';

it('keeps the last logId and extracts status/transport tokens', () => {
  const text = [
    'logId=first-id-1',
    'HTTP Error Response: 503 Service Unavailable',
    'upstream socket ECONNRESET',
    'x-tt-logid: last-id-2',
  ].join('\n');
  expect(extractTextDiagnostics(text)).toEqual({
    logId: 'last-id-2', httpStatus: 503, transportCode: 'ECONNRESET',
  });
});

it('returns only shape-like tokens; downstream validation rejects punctuation', () => {
  expect(extractTextDiagnostics('logId=abc-def_123 ')).toEqual({ logId: 'abc-def_123' });
  // The scanner keeps the raw capture; the wire parser rejects characters the
  // logId grammar does not allow (covered in bytedcli-exec-protocol tests).
  expect(extractTextDiagnostics('logId=abc.def;')).toEqual({ logId: 'abc.def;' });
  expect(extractTextDiagnostics('transport ETIMEDOUT then EAI_AGAIN')).toEqual({ transportCode: 'ETIMEDOUT' });
  expect(extractTextDiagnostics('HTTP status 429')).toEqual({ httpStatus: 429 });
  expect(extractTextDiagnostics('no diagnostics here')).toEqual({});
});

it('bounds the scanned tail so diagnostics before the window are dropped', () => {
  // HTTP/transport tokens sit BEFORE the oversized padding, outside the 64 KiB
  // tail. With the window they must be absent; removing the slice would also
  // surface httpStatus/transportCode and make this exact-object assertion red.
  const raw = 'HTTP Error Response: 503 ECONNRESET '
    + 'x'.repeat(DIAGNOSTIC_TEXT_SCAN_LIMIT + 4096)
    + ' logId=tail-id';
  expect(extractTextDiagnostics(raw)).toEqual({ logId: 'tail-id' });

  // Positive control: the final id is always inside the window even for a
  // maximal field. A separator is required for the leading word boundary.
  const denseTail = 'y'.repeat(DIAGNOSTIC_TEXT_SCAN_LIMIT * 2) + ' logId=final-id';
  expect(extractTextDiagnostics(denseTail)).toEqual({ logId: 'final-id' });
});

// Resource guard for the P2 matchAll materialization amplification. A dense
// field (~600k matches / ~7.8 MiB) must scan inside a 64 MiB old-space cap.
// The previous `[...text.matchAll()]` implementation needs well over that and
// the child aborts with OOM; streaming keeps only the final capture. A
// constrained child is used instead of timing/heap thresholds in-process.
it('streams dense match fields inside a bounded heap', () => {
  const nodeBin = resolveNodeExecutable();
  if (!nodeBin) throw new Error('real Node executable required for the heap-bounded scanner regression');
  const moduleUrl = new URL('../src/core/bytedcli-diagnostic-text.ts', import.meta.url).href;
  const source = [
    `const mod = await import(${JSON.stringify(moduleUrl)});`,
    "const text = 'logId=ABCDEF '.repeat(600000);",
    'const result = mod.lastLogIdInText(text);',
    "if (result !== 'ABCDEF') { console.error('bad logId', result); process.exit(1); }",
    "console.log('scanner-ok');",
  ].join('\n');
  const child = spawnSync(nodeBin,
    ['--max-old-space-size=64', '--import', 'tsx', '--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  expect(child.status, `scanner child failed: ${child.stderr?.slice(-800)}`).toBe(0);
  expect(child.stdout).toContain('scanner-ok');
});
