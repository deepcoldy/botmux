import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOST_PATH_RE,
  TraceRedactionLeakError,
  createExportRedactionBase,
  hasPemKeyLeak,
} from '../src/cli/trace-redaction.js';
import { runTraceCommand, type TraceBundleV1 } from '../src/cli/trace-command.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-trace-hardening-'): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('multi-layer escaped Unicode non-ASCII name redaction and leak detection', () => {
  it('redacts and detects 1..7 backslash Unicode-escaped Chinese person and chat names across scrubText and assertNoLeak', () => {
    const tr = createExportRedactionBase(Buffer.alloc(32, 11), false).forTrace();
    tr.collect({ senderName: '张三', chatName: '核心告警-张三群' });

    for (const bsCount of [1, 2, 3, 4, 5, 6, 7]) {
      const bs = '\\'.repeat(bsCount);
      const escapedPerson = `${bs}u5f20${bs}u4e09`;
      const escapedPersonUpper = `${bs}u5F20${bs}u4E09`;
      const escapedChat = `${bs}u6838${bs}u5fc3${bs}u544a${bs}u8b66-${bs}u5f20${bs}u4e09${bs}u7fa4`;

      expect(tr.scrubText(`mention ${escapedPerson} ok`), `person bs=${bsCount}`).toBe('mention <person> ok');
      expect(tr.scrubText(`mention ${escapedPersonUpper} ok`), `person upper bs=${bsCount}`).toBe('mention <person> ok');
      expect(tr.scrubText(`group ${escapedChat} ok`), `chat bs=${bsCount}`).toBe('group <chat> ok');

      expect(() => tr.assertNoLeak({ x: escapedPerson }), `assert obj person bs=${bsCount}`)
        .toThrow(TraceRedactionLeakError);
      expect(() => tr.assertNoLeak(`mention ${escapedPerson} ok`), `assert text person bs=${bsCount}`)
        .toThrow(TraceRedactionLeakError);
      expect(() => tr.assertNoLeak({ x: escapedPersonUpper }), `assert obj person upper bs=${bsCount}`)
        .toThrow(TraceRedactionLeakError);
      expect(() => tr.assertNoLeak({ x: escapedChat }), `assert obj chat bs=${bsCount}`)
        .toThrow(TraceRedactionLeakError);
    }

    // Valid JSON container strings with 1-, 2-, and 4-backslash Unicode escapes also fail closed.
    for (const jsonBsCount of [1, 2, 4]) {
      const bs = '\\'.repeat(jsonBsCount);
      expect(() => tr.assertNoLeak(`{"x":"${bs}u5f20${bs}u4e09"}`), `assert json person bs=${jsonBsCount}`)
        .toThrow(TraceRedactionLeakError);
      expect(() => tr.assertNoLeak(`{"x":"${bs}u6838${bs}u5fc3${bs}u544a${bs}u8b66"}`), `assert json chat bs=${jsonBsCount}`)
        .toThrow(TraceRedactionLeakError);
    }

    // With keepNames=true, chat names are preserved while multi-escaped person names still fail closed.
    const trKeep = createExportRedactionBase(Buffer.alloc(32, 12), true).forTrace();
    trKeep.collect({ senderName: '张三', chatName: '核心告警-张三群' });
    const dblPerson = '\\\\u5f20\\\\u4e09';
    const dblChat = '\\\\u6838\\\\u5fc3\\\\u544a\\\\u8b66';
    expect(trKeep.scrubText(`chat=${dblChat} user=${dblPerson}`)).toBe(`chat=${dblChat} user=<person>`);
    expect(() => trKeep.assertNoLeak(`chat=${dblChat}`)).not.toThrow();
    expect(() => trKeep.assertNoLeak(`user=${dblPerson}`)).toThrow(TraceRedactionLeakError);
  });

  it('scrubs double- and triple-escaped Chinese names inside truncated nested JSON during trace export and stays linear on backslash runs', async () => {
    const root = makeTempDir();
    const traceDir = join(root, 'traces');
    const dayDir = join(traceDir, '2026-12-20', '20261220-100000-核心告警-张三群-sess1');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(join(dayDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      sessionId: 'sess-unicode-1',
      chatId: 'oc_uni1',
      chatType: 'group',
      chatName: '核心告警-张三群',
      traceMode: 'general',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:01:00.000Z',
      turnCount: 1,
    }));
    const truncatedPayload =
      'truncated {"senderName":"张三","double":"\\\\u5f20\\\\u4e09","quad":"\\\\\\\\u5f20\\\\\\\\u4e09","chat":"\\\\u6838\\\\u5fc3\\\\u544a\\\\u8b66"…';
    writeFileSync(join(dayDir, 'events.jsonl'), JSON.stringify({
      type: 'turn',
      at: '2026-12-20T10:00:30.000Z',
      note: truncatedPayload,
    }) + '\n');

    const outPath = join(root, 'out.json');
    const stdout: string[] = [];
    const code = await runTraceCommand(
      ['export', '--dir', traceDir, '--out', outPath, '--json'],
      { stdout: line => stdout.push(line), stderr: () => {} },
    );
    expect(code).toBe(0);
    const rawOut = readFileSync(outPath, 'utf8');
    expect(rawOut).not.toContain('张三');
    expect(rawOut).not.toContain('u5f20');
    expect(rawOut).not.toContain('u4e09');
    expect(rawOut).not.toContain('u6838');
    const bundle = JSON.parse(rawOut) as TraceBundleV1;
    expect(String(bundle.traces[0]!.events[0]!.note)).toContain('"double":"<person>"');
    expect(String(bundle.traces[0]!.events[0]!.note)).toContain('"quad":"<person>"');
    expect(String(bundle.traces[0]!.events[0]!.note)).toContain('"chat":"<chat>"');

    // Linear-time safety on long backslash runs before partial escapes.
    const tr = createExportRedactionBase(Buffer.alloc(32, 13), false).forTrace();
    tr.collect({ senderName: '张三' });
    const pathological = `${'\\'.repeat(100_000)}u5f20${'\\'.repeat(100_000)}u9999`;
    const t0 = performance.now();
    expect(tr.scrubText(pathological)).toBe(pathological);
    expect(() => tr.assertNoLeak(pathological)).not.toThrow();
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe('processIdentityTags quote and nested escaped-quote hardening', () => {
  it('redacts apostrophes inside double-quoted attributes, double quotes inside single-quoted attributes, and mixed quote styles', () => {
    const tr = createExportRedactionBase(Buffer.alloc(32, 21), false).forTrace();
    const input = [
      '<sender open_id="ou_101" name="O\'Brien" chat_name=\'Ops "Core"\'>hello</sender>',
      '<sender open_id=\'ou_102\' name=\'Bob "Bobby"\' display_name="Alice \\"Ace\\"">world</sender>',
      '<sender name=\'O\\\'Connor\'>msg</sender>',
      'Later prose mentions O\'Brien, Bob "Bobby", Alice "Ace", O\'Connor and Ops "Core".',
    ].join('\n');

    tr.collect({ text: input });
    const scrubbed = tr.scrubText(input);

    for (const leaked of ['O\'Brien', 'Bob "Bobby"', 'Alice "Ace"', 'O\'Connor', 'Ops "Core"', 'ou_101', 'ou_102']) {
      expect(scrubbed, leaked).not.toContain(leaked);
    }
    expect(scrubbed).toContain('name="<person>"');
    expect(scrubbed).toContain('chat_name=\'<chat>\'');
    expect(scrubbed).toContain('name=\'<person>\'');
    expect(scrubbed).toContain('display_name="<person>"');
    expect(scrubbed).toContain('Later prose mentions <person>, <person>, <person>, <person> and <chat>.');
    expect(() => tr.assertNoLeak(scrubbed)).not.toThrow();
    expect(() => tr.assertNoLeak('Residual O\'Brien leak')).toThrow(TraceRedactionLeakError);
    expect(() => tr.assertNoLeak('Residual Bob "Bobby" leak')).toThrow(TraceRedactionLeakError);
  });

  it('redacts <sender> and <at> tags with escaped quotes inside nested JSON fragments across escape layers', () => {
    const tr = createExportRedactionBase(Buffer.alloc(32, 22), false).forTrace();
    const layer1 =
      'truncated {"prompt":"<sender open_id=\\"ou_201\\" name=\\"O\'Brien\\" chat_name=\\"Team \\\\\\"Alpha\\\\\\"\\">hi <at user_id=\\"ou_202\\">被艾特甲</at> and <at open_id=\\"ou_203\\" name=\\"N\'Golo\\">被艾特乙<\\/at></sender>","tail":"O\'Brien & 被艾特甲 & 被艾特乙"…';
    const layer2 =
      'truncated {\\"prompt\\":\\"<sender open_id=\\\\\\"ou_204\\\\\\" name=\\\\\\"D\'Angelo\\\\\\">ping <at id=\\\\\\"ou_205\\\\\\">被艾特丙</at></sender>\\"…';

    tr.collect({ a: layer1, b: layer2 });
    const out1 = tr.scrubText(layer1);
    const out2 = tr.scrubText(layer2);

    for (const leaked of ['O\'Brien', 'Team "Alpha"', 'Alpha', '被艾特甲', '被艾特乙', 'N\'Golo', 'ou_201', 'ou_202', 'ou_203']) {
      expect(out1, leaked).not.toContain(leaked);
    }
    expect(out1).toContain('name=\\"<person>\\"');
    expect(out1).toContain('chat_name=\\"<chat>\\"');
    expect(out1).toContain('<person></at>');
    expect(out1).toContain('name=\\"<person>\\"><person><\\/at>');
    expect(out1).toContain('"tail":"<person> & <person> & <person>"');

    for (const leaked of ['D\'Angelo', '被艾特丙', 'ou_204', 'ou_205']) {
      expect(out2, leaked).not.toContain(leaked);
    }
    expect(out2).toContain('name=\\\\\\"<person>\\\\\\"');
    expect(out2).toContain('<person></at>');

    expect(() => tr.assertNoLeak({ out1, out2 })).not.toThrow();

    // keepNames=true preserves chat_name in escaped tags while still redacting person names.
    const trKeep = createExportRedactionBase(Buffer.alloc(32, 23), true).forTrace();
    const keepInput = 'truncated {"prompt":"<sender name=\\"O\'Brien\\" chat_name=\\"Ops Core\\">hi</sender>"…';
    trKeep.collect({ text: keepInput });
    const keepOut = trKeep.scrubText(keepInput);
    expect(keepOut).toContain('name=\\"<person>\\"');
    expect(keepOut).toContain('chat_name=\\"Ops Core\\"');
  });

  it('stays linear on malformed long <sender> and <at> tags without closing quotes', () => {
    const tr = createExportRedactionBase(Buffer.alloc(32, 24), false).forTrace();
    const malformed = `<sender name="${'a'.repeat(400)} ` + `<at user_id="${'b'.repeat(400)}>`.repeat(200);
    const t0 = performance.now();
    tr.collect({ text: malformed });
    tr.scrubText(malformed);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe('Windows host path redaction', () => {
  it('redacts single-backslash, JSON-escaped backslash, forward-slash, file:///, and case-variant Windows user paths without harming URLs or prose', () => {
    const tr = createExportRedactionBase(Buffer.alloc(32, 31), false).forTrace();

    const samples: Array<[string, string]> = [
      ['C:\\Users\\alice\\repo\\secret.ts', '<workspace>'],
      ['c:\\users\\alice\\desktop\\notes.txt', '<workspace>'],
      ['C:\\\\Users\\\\alice\\\\repo\\\\secret.ts', '<workspace>'],
      ['C:\\\\\\\\Users\\\\\\\\alice\\\\\\\\repo', '<workspace>'],
      ['C:/Users/alice/repo/app.ts', '<workspace>'],
      ['file:///C:/Users/alice/repo/app.ts', '<workspace>'],
      ['file:///C:\\Users\\alice\\repo\\app.ts', '<workspace>'],
      ['D:\\ProgramData\\vendor\\config.json', '<workspace>'],
      ['D:\\\\ProgramData\\\\vendor\\\\config.json', '<workspace>'],
      ['C:\\Temp\\trace-dump.log', '<workspace>'],
      ['C:\\\\Temp\\\\trace-dump.log', '<workspace>'],
      ['代码在 C:\\Users\\张三\\project，文档在 D:\\Users\\李四\\a.ts；完成', '代码在 <workspace>，文档在 <workspace>；完成'],
      ['truncated {\\"cwd\\":\\"C:\\\\\\\\Users\\\\\\\\alice\\\\\\\\repo\\"}', 'truncated {\\"cwd\\":\\"<workspace>\\"}'],
      // Non-sensitive paths and URLs must stay intact.
      ['relative src/cli/trace-redaction.ts stays', 'relative src/cli/trace-redaction.ts stays'],
      ['token fooC:\\Users\\alice\\doc stays', 'token fooC:\\Users\\alice\\doc stays'],
      ['url https://example.com/Users/alice/doc stays', 'url https://example.com/Users/alice/doc stays'],
      ['system C:\\Windows\\System32\\cmd.exe stays', 'system C:\\Windows\\System32\\cmd.exe stays'],
    ];

    for (const [raw, expected] of samples) {
      expect(tr.scrubText(raw), raw).toBe(expected);
    }

    // Direct HOST_PATH_RE check on backslash-escaped Windows path.
    HOST_PATH_RE.lastIndex = 0;
    expect(HOST_PATH_RE.test('C:\\\\Users\\\\bob\\\\work')).toBe(true);

    // sanitizeValue recognizes forward-slash and backslash Windows paths under path/filePath keys.
    expect(tr.sanitizeValue({
      filePath: 'C:/Users/alice/project/index.ts',
      path: 'D:\\Users\\bob\\project\\main.ts',
      relative: 'src/cli/trace-redaction.ts',
    })).toEqual({
      filePath: '<workspace>',
      path: '<workspace>',
      relative: 'src/cli/trace-redaction.ts',
    });
  });
});

describe('hasPemKeyLeak variant header and footer boundaries', () => {
  it('detects hyphenated, underscored, tabbed, split-line, and orphaned END private/secret key markers', () => {
    const leakedMarkers = [
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN RSA PRIVATE KEY-----',
      '-----BEGIN EC PRIVATE KEY-----',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      '-----BEGIN PRIVATE-KEY-----',
      '-----BEGIN RSA-PRIVATE-KEY-----',
      '-----BEGIN ED25519-PRIVATE-KEY-----',
      '-----BEGIN RSA_PRIVATE_KEY-----',
      '-----BEGIN RSA_PRIVATE_KEY_BLOCK-----',
      '-----BEGIN PUTTY-USER-KEY-FILE-2-----',
      '-----BEGIN NIST P-256 PRIVATE KEY-----',
      '-----BEGIN PRIVATE\tKEY-----',
      '-----BEGIN PRIVATE\nKEY-----',
      '-----BEGIN RSA PRIVATE\r\nKEY-----',
      '-----END PRIVATE KEY-----',
      '-----END RSA PRIVATE KEY-----',
      '-----END EC PRIVATE KEY-----',
      '-----END OPENSSH PRIVATE KEY-----',
      '-----END ENCRYPTED PRIVATE KEY-----',
      '-----END PGP PRIVATE KEY BLOCK-----',
      '-----END PRIVATE-KEY-----',
      '-----END RSA_PRIVATE_KEY-----',
      '-----END SECRET KEY-----',
      '-----END PRIVATE\nKEY-----',
    ];

    const tr = createExportRedactionBase(Buffer.alloc(32, 41), false).forTrace();
    for (const marker of leakedMarkers) {
      expect(hasPemKeyLeak(marker), marker).toBe(true);
      expect(() => tr.assertNoLeak({ raw: marker }), `assertNoLeak ${marker}`)
        .toThrow(TraceRedactionLeakError);
    }
  });

  it('does not false-positive on normal prose, certificates, or END PUBLIC KEY and remains linear on long dash runs', () => {
    const safeInputs = [
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG\n-----END CERTIFICATE-----',
      '-----BEGIN CERTIFICATE----- describes key exchange',
      '-----END PUBLIC KEY-----',
      '-----END CERTIFICATE-----',
      '--- end of key summary ---',
      '--- begin --- key',
      '--- begin - key',
      '--- begin section\nthe key is ok',
      '-----BEGIN KEYBOARD-----',
      `-----BEGIN ${'A'.repeat(41)}KEY-----`,
      `${'-'.repeat(200_000)} BEGIN NOT_A_PRIVATE_BLOCK`,
      `${'-'.repeat(200_000)} END NOT_A_PRIVATE_BLOCK`,
    ];

    const t0 = performance.now();
    for (const safe of safeInputs) {
      expect(hasPemKeyLeak(safe), safe.slice(0, 80)).toBe(false);
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
