import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync, unlinkSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleFederationSpokeApi } from '../src/dashboard/federation-spoke-api.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import {
  MAX_ROLE_BYTES, TeamRoleReadError, invalidateTeamRoleCache, teamRolePaths, withTeamRoleLock,
  readTeamRoleForDisplay, readTeamRoleInjectMode, readTeamRoleInjectModeStrict, readTeamRoleStrict,
} from '../src/core/role-resolver.js';
import { buildTeamRoster } from '../src/services/team-roster.js';
import { encodeTeamRoleMode, isRoleInjectMode } from '../src/core/role-inject-mode.js';
import { setBotCapability, clearBotCapability } from '../src/services/bot-profile-store.js';
import { jsonRes } from '../src/dashboard/http.js';

let dataDir = '';

// 非文本断言：可选变异只在内存摘除守卫，随后用真实请求和文件系统执行行为测试。
function mutatedRoute(): typeof handleFederationSpokeApi {
  const select = (file: string, names: string[]) => {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    return source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text ?? ''))
      .map(n => n.getText(source)).join('\n');
  };
  let code = [
    select('../src/core/role-resolver.ts', ['updateTeamRole', 'readTeamRoleText', 'setTeamRoleFile', 'normalizeRoleContent', 'truncateToByteLimit']),
    select('../src/dashboard/federation-spoke-api.ts', ['readBody', 'handleFederationSpokeApi']),
  ].join('\n');
  const guards: Record<string, [string, string]> = {
    cas: ['before.role !== expected.role || before.injectMode !== expected.injectMode', 'false'],
    role: ['before.role !== expected.role', 'false'],
    mode: ['before.injectMode !== expected.injectMode', 'false'],
    strict: ['const before = readTeamRoleStrict(', 'const before = readTeamRoleForDisplay('],
    budget: ["field === 'role' ? 2 * MAX_ROLE_BYTES * 6 + 1024 : undefined", 'undefined'],
    stream: ['total > maxBytes', 'false'],
    persisted: ['buf.length <= MAX_ROLE_BYTES', 'true'],
  };
  const name = process.env.ROLE_CAS_REVIEW_MUTATION!;
  const guard = guards[name];
  if (!guard || code.split(guard[0]).length !== 2) throw Error(`Expected one mutation site for ${name}`);
  code = code.replace(guard[0], guard[1]);
  const compiled = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const scope = {
    readFileSync, unlinkSync, atomicWriteFileSync, MAX_ROLE_BYTES, TeamRoleReadError, invalidateTeamRoleCache,
    teamRolePaths, withTeamRoleLock, readTeamRoleForDisplay, readTeamRoleStrict, readTeamRoleInjectMode,
    buildTeamRoster, setBotCapability, clearBotCapability, encodeTeamRoleMode, isRoleInjectMode, jsonRes, exports: {},
  };
  return new Function('scope', `with(scope) { ${compiled}; return handleFederationSpokeApi; }`)(scope);
}
const route = process.env.ROLE_CAS_REVIEW_MUTATION ? mutatedRoute() : handleFederationSpokeApi;

function request(body: unknown, pause?: () => Promise<void>): any {
  return { method: body === undefined ? 'GET' : 'PUT', headers: {}, async *[Symbol.asyncIterator]() {
    if (body === undefined) return;
    const bytes = Buffer.from(JSON.stringify(body)), middle = Math.floor(bytes.length / 2);
    yield bytes.subarray(0, middle);
    if (pause) await pause();
    yield bytes.subarray(middle);
  } };
}
async function call(body?: unknown, pause?: () => Promise<void>, field = 'role', directory = dataDir) {
  const res: any = { status: 0, body: '', setHeader() {}, writeHead(status: number) { this.status = status; }, end(body: string) { this.body = body; } };
  await route(request(body, pause), res, new URL(`http://localhost/api/team/local-bots/cli_test/${field}`), { dataDir: directory });
  return { status: res.status, ...JSON.parse(res.body) };
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
  dataDir = mkdtempSync(join(tmpdir(), 'role-cas-review-'));
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([{ larkAppId: 'cli_test', botName: 'Test', cliId: 'claude' }]));
});
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });

describe('role condition request-stream review', () => {
  it('compares compact snapshots strictly across a concurrent mode-only edit', async () => {
    await call({ role: 'original', injectMode: 'compact' });
    expect(await call()).toMatchObject({ role: 'original', injectMode: 'compact' });
    const edit = { role: 'new', injectMode: 'compact', expectedRole: 'original', expectedInjectMode: 'compact' };
    expect(await call(edit, async () => { await call({ role: 'original', injectMode: 'once' }); })).toMatchObject({ status: 409 });
    expect(await call({ ...edit, expectedInjectMode: 'once' })).toMatchObject({ status: 200, injectMode: 'compact' });
    expect(await call({ ...edit, expectedRole: 'new', injectMode: 'every' })).toMatchObject({ status: 200, injectMode: 'every' });
  });

  it.each(['role', 'injectMode', 'delete'])('preserves a concurrent %s intervention during body delivery', async kind => {
    await call({ role: 'original', injectMode: 'once' }); const snapshot = await call();
    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: snapshot.role, expectedInjectMode: snapshot.injectMode }, async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await call({ role: kind === 'delete' ? '' : kind === 'role' ? 'operator edit' : 'original', injectMode: kind === 'injectMode' ? 'every' : 'once' });
    });
    expect(result.status).toBe(409);
    const actual = await call();
    expect(actual.role).toBe(kind === 'delete' ? '' : kind === 'role' ? 'operator edit' : 'original');
    expect(actual.injectMode).toBe(kind === 'injectMode' ? 'every' : 'once');
  });

  it.each(['corrupt', 'eisdir'])('fails closed without touching either file when inject mode is unreadable: %s', async kind => {
    await call({ role: 'original', injectMode: 'once' });
    const rolePath = join(dataDir, 'team-roles', 'cli_test.md');
    const metaPath = join(dataDir, 'team-roles', 'cli_test.meta.json');
    if (kind === 'corrupt') writeFileSync(metaPath, '{"inject":');
    else { unlinkSync(metaPath); mkdirSync(metaPath); }
    expect(await call()).toMatchObject({ role: 'original', injectMode: 'every' });

    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: 'original', expectedInjectMode: 'every' });
    expect(result.status).toBe(500);
    expect(result.error).toBe('role_read_failed');
    expect(readFileSync(rolePath, 'utf-8')).toBe('original');
    if (kind === 'corrupt') expect(readFileSync(metaPath, 'utf-8')).toBe('{"inject":');
    else expect(statSync(metaPath).isDirectory()).toBe(true);
  });

  it.each([
    ['null', 'null'],
    ['missing inject', '{}'],
    ['invalid inject', '{"inject":"bogus"}'],
    ['array', '[]'],
  ])('fails closed for syntactically valid but malformed metadata: %s', async (_kind, malformed) => {
    await call({ role: 'original', injectMode: 'once' });
    const rolePath = join(dataDir, 'team-roles', 'cli_test.md');
    const metaPath = join(dataDir, 'team-roles', 'cli_test.meta.json');
    writeFileSync(metaPath, malformed);
    expect(await call()).toMatchObject({ role: 'original', injectMode: 'every' });

    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: 'original', expectedInjectMode: 'every' });
    expect(result.status).toBe(500);
    expect(result.error).toBe('role_read_failed');
    expect(readFileSync(rolePath, 'utf-8')).toBe('original');
    expect(readFileSync(metaPath, 'utf-8')).toBe(malformed);
  });

  it('displays the requested data directory and falls back even when default metadata is valid', async () => {
    await call({ role: 'default installation', injectMode: 'once' });
    const otherDir = join(dataDir, 'alternate-installation');
    const roles = join(otherDir, 'team-roles');
    mkdirSync(roles, { recursive: true });
    writeFileSync(join(otherDir, 'bots-info.json'), readFileSync(join(dataDir, 'bots-info.json')));
    writeFileSync(join(roles, 'cli_test.md'), 'alternate role');
    writeFileSync(join(roles, 'cli_test.meta.json'), '{"inject":');
    expect(await call(undefined, undefined, 'role', otherDir)).toMatchObject({
      status: 200, role: 'alternate role', injectMode: 'every',
    });
    expect(await call()).toMatchObject({ role: 'default installation', injectMode: 'once' });
  });

  it('uses the alternate directory for both values in a conditional PUT', async () => {
    await call({ role: 'default installation', injectMode: 'every' });
    const otherDir = join(dataDir, 'alternate-installation');
    mkdirSync(otherDir);
    writeFileSync(join(otherDir, 'bots-info.json'), readFileSync(join(dataDir, 'bots-info.json')));
    await call({ role: 'alternate role', injectMode: 'once' }, undefined, 'role', otherDir);
    expect(await call({ role: 'replacement', expectedRole: 'alternate role', expectedInjectMode: 'once' },
      undefined, 'role', otherDir)).toMatchObject({ status: 200, role: 'replacement', injectMode: 'once' });
    expect(await call()).toMatchObject({ role: 'default installation', injectMode: 'every' });
  });

  it('classifies an unreadable role as a read failure and preserves the mode', async () => {
    await call({ role: 'original', injectMode: 'once' });
    const rolePath = join(dataDir, 'team-roles', 'cli_test.md');
    unlinkSync(rolePath);
    mkdirSync(rolePath);
    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: '', expectedInjectMode: 'once' });
    expect(result).toMatchObject({ status: 500, error: 'role_read_failed' });
    expect(statSync(rolePath).isDirectory()).toBe(true);
    expect(readTeamRoleInjectModeStrict('cli_test', dataDir)).toBe('once');
  });

  it('accepts an explicit valid every value in the sidecar', async () => {
    await call({ role: 'original', injectMode: 'once' });
    const metaPath = join(dataDir, 'team-roles', 'cli_test.meta.json');
    writeFileSync(metaPath, '{"inject":"every"}');
    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: 'original', expectedInjectMode: 'every' });
    expect(result.status).toBe(200);
    expect(result.role).toBe('replacement');
  });

  it('treats an actually absent sidecar as the legacy every default', async () => {
    await call({ role: 'original' });
    const metaPath = join(dataDir, 'team-roles', 'cli_test.meta.json');
    expect(existsSync(metaPath)).toBe(false);
    const result = await call({ role: 'replacement', injectMode: 'once', expectedRole: 'original', expectedInjectMode: 'every' });
    expect(result.status).toBe(200);
    expect(result.role).toBe('replacement');
    expect((await call()).injectMode).toBe('once');
  });

  it('rejects an every expectation against a healthy once sidecar', async () => {
    await call({ role: 'original', injectMode: 'once' });
    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: 'original', expectedInjectMode: 'every' });
    expect(result.status).toBe(409);
    expect(await call()).toMatchObject({ role: 'original', injectMode: 'once' });
  });

  it('allows only one of two requests with the same observed state', async () => {
    await call({ role: 'original', injectMode: 'once' });
    const bodies = ['first', 'second'].map(role => ({ role, injectMode: 'every', expectedRole: 'original', expectedInjectMode: 'once' }));
    const results = await Promise.all(bodies.map(body => call(body)));
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(['first', 'second']).toContain((await call()).role);
  });

  it('keeps partial writes visible and requires a fresh state before retry', async () => {
    await call({ role: 'original', injectMode: 'every' });
    const body = { role: 'replacement', injectMode: 'once', expectedRole: 'original', expectedInjectMode: 'every' };
    const metaPath = teamRolePaths('cli_test', dataDir).meta;
    // The existing sidecar is readable, but the atomic writer cannot create a
    // longer sibling of a maximum-length leaf at the symlink's destination.
    const existing = join(dataDir, 'm'.repeat(255));
    writeFileSync(existing, '{"inject":"every"}');
    symlinkSync(existing, metaPath);
    await expect(call(body)).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    unlinkSync(metaPath);
    expect(await call()).toMatchObject({ role: 'replacement', injectMode: 'every' });
    expect((await call(body)).status).toBe(409);
    expect((await call({ ...body, expectedRole: 'replacement' })).status).toBe(200);
    expect(await call()).toMatchObject({ role: 'replacement', injectMode: 'once' });
  });

  it.each(['ascii', 'escaped'])('accepts conditional replacement of maximum-sized %s role values', async encoding => {
    const original = (encoding === 'ascii' ? 'a' : '\u0001').repeat(32 * 1024);
    const replacement = (encoding === 'ascii' ? 'b' : '\u0002').repeat(32 * 1024);
    expect((await call({ role: original, injectMode: 'once' })).status).toBe(200);
    const snapshot = await call(); expect(snapshot.role).toBe(original);
    const result = await call({ role: replacement, injectMode: 'every', expectedRole: snapshot.role, expectedInjectMode: snapshot.injectMode });
    expect(result.status).toBe(200);
    expect(result.role).toBe(replacement);
    expect((await call()).role).toBe(replacement);
  });

  it('rejects an over-budget request before changing either persisted value', async () => {
    await call({ role: 'original', injectMode: 'once' });
    const result = await call({ role: 'replacement', injectMode: 'every', expectedRole: 'original',
      expectedInjectMode: 'once', padding: 'x'.repeat(400000) });
    expect(result.status).toBe(400);
    expect(await call()).toMatchObject({ role: 'original', injectMode: 'once' });
  });

  it('retains the smaller request budget for capability edits', async () => {
    const result = await call({ capability: 'test', padding: 'x'.repeat(65536) }, undefined, 'capability');
    expect(result.status).toBe(400);
  });

  it('does not enlarge the persisted role limit when increasing the JSON budget', async () => {
    const result = await call({ role: 'x'.repeat(33000), injectMode: 'once' });
    expect(result.status).toBe(200);
    expect(result.role).toBe('x'.repeat(32768));
    expect((await call()).role).toBe('x'.repeat(32768));
  });
});
