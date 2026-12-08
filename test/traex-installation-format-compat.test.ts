import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireTraexRuntimeLease,
  acquireTraexRuntimePeerLease,
  precheckTraexRuntime,
  type TraexRuntimeLease,
} from '../src/services/traex-runtime-gate.js';
import { acquireTraexRuntimeStart, readTraexRuntimeOccupants } from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { materializeTraexSnapshot, traexInstallationFormatKey, traexSnapshotBytesStillMatch } from '../src/services/traex-runtime-snapshot.js';

const roots: string[] = [];
const metadata = { version: 'test', auto_update: true, note: 'two  spaces; quote " and backslash \\' };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bmx-install-format-'));
  roots.push(root);
  const releaseDir = join(root, 'release');
  mkdirSync(releaseDir);
  // These tests exercise admission and never exec this content fixture.
  writeFileSync(join(releaseDir, 'traex'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3, 4]));
  chmodSync(join(releaseDir, 'traex'), 0o700);
  writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'helper-a');
  const installation = join(releaseDir, 'trae-installation.json');
  writeFileSync(installation, JSON.stringify(metadata));
  const input = {
    traeHome: join(root, 'home'), releaseDir, snapshotsRoot: join(root, 'snapshots'),
    workerPid: process.pid, workerStart: readProcessStartIdentity(process.pid),
    daemonPid: process.pid, daemonStart: readProcessStartIdentity(process.pid), waitMs: 0,
  };
  return { root, releaseDir, installation, input };
}
async function running(input: ReturnType<typeof fixture>['input']): Promise<TraexRuntimeLease> {
  const result = await acquireTraexRuntimeLease(input);
  if (result.kind !== 'granted') throw new Error(`fixture admission failed: ${result.kind}`);
  await result.lease.markRunning(process.pid, readProcessStartIdentity(process.pid));
  return result.lease;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('installation formatting does not change cache compatibility', () => {
  it('admits a formatted installation while three legacy raw-key occupants remain alive', async () => {
    const f = fixture();
    const old = [await running(f.input), await running(f.input), await running(f.input)];
    const originalBytes = readFileSync(old[0]!.snapshot.installationPath!, 'utf8');
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2) + '\n');
    const next = await acquireTraexRuntimeLease(f.input);
    expect(next.kind).toBe('granted');
    if (next.kind !== 'granted') return;
    expect(next.lease.snapshot.comboKey).not.toBe(old[0]!.snapshot.comboKey);
    expect(readFileSync(old[0]!.snapshot.installationPath!, 'utf8')).toBe(originalBytes);
    expect(readFileSync(next.lease.snapshot.installationPath!, 'utf8')).toBe(readFileSync(f.installation, 'utf8'));
    const occupants = readTraexRuntimeOccupants(old[0]!.domain)!;
    expect(occupants).toHaveLength(4);
    expect(new Set(occupants.map(o => o.comboKey)).size).toBe(2);
  });

  it.each([
    { name: 'tabs and CRLF', render: () => JSON.stringify(metadata, null, '\t').replaceAll('\n', '\r\n') },
    { name: 'leading and trailing whitespace', render: () => ` \r\n${JSON.stringify(metadata)}\t ` },
  ])('admits $name without changing escaped string contents', async ({ render }) => {
    const f = fixture(); await running(f.input);
    writeFileSync(f.installation, render());
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('granted');
  });

  it.each([
    { name: 'string whitespace', change: (f: ReturnType<typeof fixture>) => writeFileSync(f.installation, JSON.stringify({ ...metadata, note: metadata.note.replace('two  spaces', 'two spaces') })) },
    { name: 'installation policy', change: (f: ReturnType<typeof fixture>) => writeFileSync(f.installation, JSON.stringify({ ...metadata, auto_update: false }, null, 2)) },
    { name: 'helper bytes', change: (f: ReturnType<typeof fixture>) => writeFileSync(join(f.releaseDir, 'traex-code-mode-host'), 'helper-b') },
    { name: 'main executable bytes', change: (f: ReturnType<typeof fixture>) => writeFileSync(join(f.releaseDir, 'traex'), readFileSync(join(f.releaseDir, 'traex')) + 'different') },
    { name: 'missing metadata', change: (f: ReturnType<typeof fixture>) => unlinkSync(f.installation) },
    { name: 'invalid JSON', change: (f: ReturnType<typeof fixture>) => writeFileSync(f.installation, '{invalid json}') },
    { name: 'oversized metadata', change: (f: ReturnType<typeof fixture>) => writeFileSync(f.installation, JSON.stringify({ ...metadata, large: ' '.repeat(1024 * 1024) })) },
  ])('still blocks $name', async ({ change }) => {
    const f = fixture(); await running(f.input);
    change(f);
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('blocked');
  });

  it('does not erase changes to numeric tokens through JSON.parse rounding', async () => {
    const f = fixture();
    writeFileSync(f.installation, '{"number":9007199254740992}');
    await running(f.input);
    writeFileSync(f.installation, '{ "number": 9007199254740993 }');
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('blocked');
  });

  it('does not reinterpret Unicode escape spelling as a formatting-only change', async () => {
    const f = fixture();
    writeFileSync(f.installation, '{"text":"\\u0061"}');
    await running(f.input);
    writeFileSync(f.installation, '{ "text": "a" }');
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('blocked');
  });

  it('refuses a snapshot whose current raw bytes no longer match its recorded identity', async () => {
    const f = fixture(); const old = await running(f.input);
    chmodSync(old.snapshot.installationPath!, 0o600);
    writeFileSync(old.snapshot.installationPath!, JSON.stringify(metadata, null, 4));
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('blocked');
  });

  it('keeps unknown registered content blocking even when a snapshot path is present', async () => {
    const f = fixture(); const old = await running(f.input);
    await acquireTraexRuntimeStart(old.domain, {
      occupantId: 'unknown', comboKey: '', snapshotDir: old.snapshot.dir, force: true, occupancyOnly: true,
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(readTraexRuntimeOccupants(old.domain)!.find(o => o.occupantId === 'unknown')!.comboKey).toBe('');
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    expect((await acquireTraexRuntimeLease(f.input)).kind).toBe('blocked');
  });

  it.each(['running', 'requested'] as const)('rechecks the %s snapshot before registration', async (side) => {
    const fixtureState = fixture();
    const old = await running(fixtureState.input);
    writeFileSync(fixtureState.installation, JSON.stringify(metadata, null, 2));
    const requested = await materializeTraexSnapshot(fixtureState.input);
    const target = (side === 'running' ? old.snapshot : requested).helperPath!;
    let checks = 0;
    const result = await acquireTraexRuntimeLease({ ...fixtureState.input, abort: () => {
      if (++checks === 2) {
        chmodSync(target, 0o600);
        writeFileSync(target, 'helper-b');
      }
      return undefined;
    } });
    expect(result.kind).toBe('blocked');
    expect(readTraexRuntimeOccupants(old.domain)).toHaveLength(1);
  });

  it('admits a peer of the new formatting variant while the old variant is still alive', async () => {
    const f = fixture(); await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    const parent = await acquireTraexRuntimeLease(f.input);
    expect(parent.kind).toBe('granted');
    if (parent.kind !== 'granted') return;
    await parent.lease.markRunning(process.pid, readProcessStartIdentity(process.pid));
    const peer = await acquireTraexRuntimePeerLease(parent.lease, {
      workerPid: process.pid, workerStart: readProcessStartIdentity(process.pid),
      daemonPid: process.pid, daemonStart: readProcessStartIdentity(process.pid), waitMs: 0,
    });
    expect(peer.kind).toBe('granted');
  });

  it('does not leave scheduled starts stuck at the stat-only precheck after formatting', async () => {
    const f = fixture(); await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    expect(precheckTraexRuntime(f.input).state).toBe('compatible');
  });

  it('keeps a changed installation value out of compatible at the scheduler precheck', async () => {
    const f = fixture(); await running(f.input);
    writeFileSync(f.installation, JSON.stringify({ ...metadata, version: 'different' }, null, 2));
    // Not format-compatible. The scheduler may still dispatch as followable
    // (the worker follows the verified in-flight content), never as compatible.
    expect(precheckTraexRuntime(f.input).state).toBe('followable');
  });
});

describe('traexInstallationFormatKey 证明边界', () => {
  it('非法 JSON、缺失文件与 raw hash 不符都拿不到格式证明', () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-format-key-unit-'));
    roots.push(root);
    const file = join(root, 'trae-installation.json');
    writeFileSync(file, '{invalid json}');
    expect(traexInstallationFormatKey(file)).toBeUndefined();
    expect(traexInstallationFormatKey(join(root, 'missing.json'))).toBeUndefined();
    writeFileSync(file, '{"version":"0.217.0"}');
    expect(traexInstallationFormatKey(file, '0'.repeat(64))).toBeUndefined();
    // 正对照：同一合法文件不带期望 hash 时必须给出键，证明上面的 undefined 来自防线而非读不到文件。
    expect(typeof traexInstallationFormatKey(file)).toBe('string');
  });

  it('只忽略字符串外空白，字符串内部空格与数字拼写差异仍然显著', () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-format-key-unit-'));
    roots.push(root);
    const compact = join(root, 'compact.json');
    const pretty = join(root, 'pretty.json');
    const changed = join(root, 'changed.json');
    writeFileSync(compact, '{"note":"two  spaces","n":9007199254740992}');
    writeFileSync(pretty, '{\n  "note": "two  spaces",\n  "n": 9007199254740992\n}');
    writeFileSync(changed, '{"note":"two spaces","n":9007199254740993}');
    const compactKey = traexInstallationFormatKey(compact);
    const prettyKey = traexInstallationFormatKey(pretty);
    const changedKey = traexInstallationFormatKey(changed);
    expect(compactKey).toBeTruthy();
    expect(prettyKey).toBe(compactKey);
    expect(changedKey).not.toBe(compactKey);
  });
});

describe('traexSnapshotBytesStillMatch 锁内字节复核', () => {
  it('哈希全部一致才为真；等长改写、内容回退与缺文件都能检出', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-format-byte-check-'));
    roots.push(root);
    const dir = join(root, 'snapshot');
    mkdirSync(dir);
    writeFileSync(join(dir, 'traex'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3, 4]));
    writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-a');
    writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify(metadata));
    const hashOf = (name: string) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
    const expected = {
      traex: hashOf('traex'),
      helper: hashOf('traex-code-mode-host'),
      installation: hashOf('trae-installation.json'),
    };
    expect(await traexSnapshotBytesStillMatch(dir, expected)).toBe(true);
    // Same-length, different bytes: the exact rewrite a coarse timestamp hides.
    writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-X');
    expect(await traexSnapshotBytesStillMatch(dir, expected)).toBe(false);
    writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-a');
    expect(await traexSnapshotBytesStillMatch(dir, expected)).toBe(true);
    unlinkSync(join(dir, 'trae-installation.json'));
    expect(await traexSnapshotBytesStillMatch(dir, expected)).toBe(false);
  });

  it('缺少可选 helper 但期望存在时为假', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-format-byte-check-'));
    roots.push(root);
    const dir = join(root, 'snapshot');
    mkdirSync(dir);
    writeFileSync(join(dir, 'traex'), 'main-bytes');
    writeFileSync(join(dir, 'trae-installation.json'), '{}');
    expect(await traexSnapshotBytesStillMatch(dir, {
      traex: createHash('sha256').update('main-bytes').digest('hex'),
      helper: createHash('sha256').update('helper-a').digest('hex'),
      installation: createHash('sha256').update('{}').digest('hex'),
    })).toBe(false);
  });
});
