import { describe, expect, it } from 'vitest';
import { scrubTraceArtifactText } from '../src/services/oncall-trace-scrub.js';

function parseLayers(raw: string, layers: number): unknown {
  let current: unknown = raw;
  for (let i = 0; i < layers; i++) {
    expect(typeof current).toBe('string');
    current = JSON.parse(current as string);
  }
  return current;
}

function stringifyLayers(value: unknown, layers: number): string {
  let current: unknown = value;
  for (let i = 0; i < layers; i++) {
    current = JSON.stringify(current);
  }
  return current as string;
}

describe('oncall-trace-scrub hardening (DoS and bypass fixes)', () => {
  describe('1. jsonKeyIntroducesColonAt: quoted list redaction and linear-time safety', () => {
    it('redacts every quoted item in a JSON-keyed list before a real colon sibling', () => {
      const input = '{"sessionIds": "SEC_QL_1", "SEC_QL_2", "SEC_QL_3", "after": "KEEP_PUBLIC_QL"}';
      const out = scrubTraceArtifactText(input);
      expect(out).not.toContain('SEC_QL_1');
      expect(out).not.toContain('SEC_QL_2');
      expect(out).not.toContain('SEC_QL_3');
      expect(out).toContain('"after": "KEEP_PUBLIC_QL"');
    });

    it('stops at single-quoted list items without scanning across later colons', () => {
      const input = "{'sessionIds': 'SEC_SQ_1', 'SEC_SQ_2', 'after': 'KEEP_PUBLIC_SQ'}";
      const out = scrubTraceArtifactText(input);
      expect(out).not.toContain('SEC_SQ_1');
      expect(out).not.toContain('SEC_SQ_2');
      expect(out).toContain("'after': 'KEEP_PUBLIC_SQ'");
    });

    it('handles escaped inner quotes inside sibling keys across serialization layers', () => {
      for (const layers of [1, 2, 3]) {
        const input = stringifyLayers({
          sessionId: 987654321,
          'api"key': `SEC_INNER_KEY_L${layers}`,
          after: `KEEP_INNER_KEY_L${layers}`,
        }, layers);
        const out = scrubTraceArtifactText(input);
        expect(out).not.toContain(`SEC_INNER_KEY_L${layers}`);
        expect(out).not.toContain('987654321');
        expect(out).toContain(`KEEP_INNER_KEY_L${layers}`);
        const parsed = parseLayers(out, layers) as Record<string, unknown>;
        expect(parsed.sessionId).toBe('<redacted>');
        expect(parsed['api"key']).toBe('<redacted>');
        expect(parsed.after).toBe(`KEEP_INNER_KEY_L${layers}`);
      }
    });

    it('stays linear on adversarial quoted comma lists without colons', () => {
      const noColonList = '{"sessionIds":' + '"item",'.repeat(4_000) + '"tail"}';
      const t0 = performance.now();
      const out = scrubTraceArtifactText(noColonList);
      const elapsedMs = performance.now() - t0;
      expect(out).not.toContain('"item"');
      expect(out).not.toContain('"tail"');
      expect(elapsedMs).toBeLessThan(200);

      const trailingColonList = '{"sessionIds":' + '"SEC_ADV",'.repeat(4_000) + '"after":"KEEP_ADV"}';
      const t1 = performance.now();
      const out2 = scrubTraceArtifactText(trailingColonList);
      const elapsedMs2 = performance.now() - t1;
      expect(out2).not.toContain('SEC_ADV');
      expect(out2).toContain('"after":"KEEP_ADV"');
      expect(elapsedMs2).toBeLessThan(200);
    });
  });

  describe('2. Escaped break/tab prefixes and Bearer/Basic double-JSON safety', () => {
    it('scrubs direct credentials immediately following escaped \\n, \\r, or \\t in serialized logs', () => {
      const secrets: Array<[string, string]> = [
        ['sk-token', 'sk-live1234567890abcd'],
        ['aws-key', 'AKIA1234567890ABCDEF'],
        ['github-pat', 'ghp_1234567890abcdefghij1234'],
        ['slack-token', 'xoxb-123456789012-abcdef'],
        ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'],
        ['bearer', 'Bearer SEC_DIRECT_BEARER_99'],
        ['basic', 'Basic dXNlcjpzZWNyZXRwYXNz'],
      ];

      for (const sep of ['\n', '\r', '\t']) {
        for (const [label, secret] of secrets) {
          for (const layers of [1, 2]) {
            const payload = { log: `prefix${sep}${secret}${sep}suffix`, keep: 'OK' };
            const serialized = stringifyLayers(payload, layers);
            const out = scrubTraceArtifactText(serialized);
            expect(out, `${label} after ${JSON.stringify(sep)} at ${layers}x JSON`).not.toContain(
              secret.includes(' ') ? secret.split(' ')[1]! : secret,
            );
            const parsed = parseLayers(out, layers) as { log: string; keep: string };
            expect(parsed.keep).toBe('OK');
            expect(parsed.log).toContain('prefix');
            expect(parsed.log).toContain('suffix');
            expect(parsed.log).toContain('<redacted>');
          }
        }
      }
    });

    it('scrubs tab-prefixed assignment keys and Cookie headers in serialized JSON', () => {
      const tabAssign = JSON.stringify({
        log: 'col1\tsessionId: SEC_TAB_SID\tuser=alice\tapi_key=SEC_TAB_API',
        after: 'KEEP_TAB',
      });
      const outAssign = scrubTraceArtifactText(tabAssign);
      expect(outAssign).not.toContain('SEC_TAB_API');
      expect(outAssign).not.toContain('SEC_TAB_SID');
      const parsedAssign = JSON.parse(outAssign) as { log: string; after: string };
      expect(parsedAssign.log).toContain('user=alice');
      expect(parsedAssign.after).toBe('KEEP_TAB');

      // Also verify an assignment right after `\t` at the end of a JSON string is scrubbed.
      const tabEnd = JSON.stringify({ log: 'col1\tpassword=SEC_TAB_PW', after: 'KEEP_PW' });
      const outEnd = scrubTraceArtifactText(tabEnd);
      expect(outEnd).not.toContain('SEC_TAB_PW');
      expect(JSON.parse(outEnd)).toEqual({ log: 'col1\tpassword=<redacted>', after: 'KEEP_PW' });

      const tabCookie = JSON.stringify({
        raw: 'Host: api.example.test\tCookie: s=SEC_TAB_COOKIE\nX-Next: KEEP_NEXT',
        after: 'KEEP_TAB_SIB',
      });
      const outCookie = scrubTraceArtifactText(tabCookie);
      expect(outCookie).not.toContain('SEC_TAB_COOKIE');
      const parsedCookie = JSON.parse(outCookie) as { raw: string; after: string };
      expect(parsedCookie.raw).toContain('X-Next: KEEP_NEXT');
      expect(parsedCookie.after).toBe('KEEP_TAB_SIB');
    });

    it('preserves closing escape backslashes for Bearer and Basic in 2x and 3x serialized JSON', () => {
      for (const layers of [2, 3]) {
        const bearerPayload = { msg: 'Bearer SEC_MULTI_BEARER', ok: true };
        const outBearer = scrubTraceArtifactText(stringifyLayers(bearerPayload, layers));
        expect(outBearer).not.toContain('SEC_MULTI_BEARER');
        expect(parseLayers(outBearer, layers)).toEqual({ msg: '<redacted>', ok: true });

        const basicPayload = { msg: 'Basic dXNlcjpzZWNyZXQ=\nnext line', ok: true };
        const outBasic = scrubTraceArtifactText(stringifyLayers(basicPayload, layers));
        expect(outBasic).not.toContain('dXNlcjpzZWNyZXQ=');
        expect(parseLayers(outBasic, layers)).toEqual({ msg: '<redacted>\nnext line', ok: true });

        // Empty Bearer value must not consume the closing escaped quote either.
        const emptyBearer = { msg: 'Bearer ', ok: true };
        const outEmpty = scrubTraceArtifactText(stringifyLayers(emptyBearer, layers));
        expect(parseLayers(outEmpty, layers)).toEqual({ msg: 'Bearer ', ok: true });
      }
    });
  });

  describe('3. Multi-layer JSON.stringify (3x/4x) and exact closing-quote modulo step', () => {
    it('scrubs string and unquoted scalar secrets across 3x and 4x serialized JSON while keeping every layer parseable', () => {
      for (const layers of [3, 4]) {
        const payload = {
          api_key: `SEC_KEY_L${layers}`,
          password: `SEC_PASS_L${layers}`,
          sessionId: 123456789,
          token: true,
          cookie: `sid=SEC_COOK_L${layers}`,
          after: `KEEP_L${layers}`,
        };
        const serialized = stringifyLayers(payload, layers);
        const out = scrubTraceArtifactText(serialized);
        expect(out).not.toContain(`SEC_KEY_L${layers}`);
        expect(out).not.toContain(`SEC_PASS_L${layers}`);
        expect(out).not.toContain('123456789');
        expect(out).not.toContain(`SEC_COOK_L${layers}`);
        const parsed = parseLayers(out, layers) as Record<string, unknown>;
        expect(parsed).toEqual({
          api_key: '<redacted>',
          password: '<redacted>',
          sessionId: '<redacted>',
          token: '<redacted>',
          cookie: '<redacted>',
          after: `KEEP_L${layers}`,
        });
      }
    });

    it('does not prematurely close on an inner quote at a structural boundary in 3x/4x serialized JSON', () => {
      for (const layers of [2, 3, 4]) {
        const payload = {
          token: `HEAD", "decoy":"TAIL_LEAK_L${layers}`,
          after: `KEEP_AFTER_L${layers}`,
        };
        const serialized = stringifyLayers(payload, layers);
        const out = scrubTraceArtifactText(serialized);
        expect(out).not.toContain(`TAIL_LEAK_L${layers}`);
        expect(out).not.toContain('HEAD');
        const parsed = parseLayers(out, layers) as Record<string, unknown>;
        expect(parsed).toEqual({
          token: '<redacted>',
          after: `KEEP_AFTER_L${layers}`,
        });
      }
    });

    it('handles trailing content backslashes across 1x, 2x, 3x, and 4x serialized JSON', () => {
      for (const layers of [1, 2, 3, 4]) {
        const payload = {
          token: `SEC_TRAILING_BS_L${layers}\\`,
          password: `SEC_TWO_BS_L${layers}\\\\`,
          after: `KEEP_BS_L${layers}`,
        };
        const serialized = stringifyLayers(payload, layers);
        const out = scrubTraceArtifactText(serialized);
        expect(out).not.toContain(`SEC_TRAILING_BS_L${layers}`);
        expect(out).not.toContain(`SEC_TWO_BS_L${layers}`);
        const parsed = parseLayers(out, layers) as Record<string, unknown>;
        expect(parsed).toEqual({
          token: '<redacted>',
          password: '<redacted>',
          after: `KEEP_BS_L${layers}`,
        });
      }
    });
  });

  describe('4. scrubUrl / decodeQueryDeep hardening', () => {
    it('catches doubly and triply percent-encoded secret keys and values', () => {
      const dblKey = scrubTraceArtifactText('https://api.example.test/v1?api%255Fkey=SEC_DBL_K&ok=1');
      expect(dblKey).toBe('https://api.example.test/v1?api%255Fkey=<redacted>&ok=1');

      const triKey = scrubTraceArtifactText('https://api.example.test/v1?api%25255Fkey=SEC_TRI_K&ok=1');
      expect(triKey).toBe('https://api.example.test/v1?api%25255Fkey=<redacted>&ok=1');

      const dblVal = scrubTraceArtifactText('https://api.example.test/v1?msg=Bearer%2520SEC_DBL_BEARER&ok=1');
      expect(dblVal).toBe('https://api.example.test/v1?msg=<redacted>&ok=1');

      const triVal = scrubTraceArtifactText('https://api.example.test/v1?msg=sk%25252D1234567890&ok=1');
      expect(triVal).toBe('https://api.example.test/v1?msg=<redacted>&ok=1');
    });

    it('splits Go encoding/json \\u0026 query separators and preserves valid JSON', () => {
      const goJson = '{"url":"https://api.example.test/v1?page=1\\u0026api_key=SEC_GO_KEY\\u0026token=SEC_GO_TOK\\u0026sort=asc"}';
      const out = scrubTraceArtifactText(goJson);
      expect(out).not.toContain('SEC_GO_KEY');
      expect(out).not.toContain('SEC_GO_TOK');
      expect(out).toBe('{"url":"https://api.example.test/v1?page=1\\u0026api_key=<redacted>\\u0026token=<redacted>\\u0026sort=asc"}');
      expect(JSON.parse(out)).toEqual({
        url: 'https://api.example.test/v1?page=1&api_key=<redacted>&token=<redacted>&sort=asc',
      });
    });

    it('scrubs encoded nested URI userinfo, PEM blocks, Cookie headers, and nested URL secrets', () => {
      const cases: Array<[string, string, string]> = [
        [
          'encoded-postgres-userinfo',
          'https://api.example.test/connect?dsn=postgres%3A%2F%2Fadmin%3ASEC_PG_ENC%40db.internal%3A5432%2Fapp&ok=1',
          'https://api.example.test/connect?dsn=<redacted>&ok=1',
        ],
        [
          'double-encoded-https-userinfo',
          'https://api.example.test/go?next=https%253A%252F%252Fuser%253ASEC_NEST_UI%2540internal.test%252Fapp&ok=1',
          'https://api.example.test/go?next=<redacted>&ok=1',
        ],
        [
          'encoded-nested-url-short-t',
          'https://api.example.test/go?next=https%3A%2F%2Fapp.test%2Fcb%3Ft%3DSEC_NEST_SHORT_T&ok=1',
          'https://api.example.test/go?next=<redacted>&ok=1',
        ],
        [
          'encoded-pem-private-key',
          'https://api.example.test/upload?pem=-----BEGIN%20PRIVATE%20KEY-----%0ASEC_PEM_Q%0A-----END%20PRIVATE%20KEY-----&ok=1',
          'https://api.example.test/upload?pem=<redacted>&ok=1',
        ],
        [
          'encoded-cookie-header',
          'https://api.example.test/proxy?hdr=Host%3A%20a%0ACookie%3A%20s%3DSEC_COOK_Q&ok=1',
          'https://api.example.test/proxy?hdr=<redacted>&ok=1',
        ],
      ];

      for (const [label, input, expected] of cases) {
        const out = scrubTraceArtifactText(input);
        expect(out, label).toBe(expected);
      }
    });

    it('scrubs sensitive query entries without a raw "=" while preserving benign flags', () => {
      expect(scrubTraceArtifactText('https://api.example.test/cb?api_key%3DSEC_NOEQ_1&ok=1'))
        .toBe('https://api.example.test/cb?<redacted>&ok=1');
      expect(scrubTraceArtifactText('https://api.example.test/cb?api%255Fkey%253DSEC_NOEQ_DBL&ok=1'))
        .toBe('https://api.example.test/cb?<redacted>&ok=1');
      expect(scrubTraceArtifactText('https://api.example.test/cb?Bearer%20SEC_NOEQ_2&ok=1'))
        .toBe('https://api.example.test/cb?<redacted>&ok=1');
      expect(scrubTraceArtifactText('https://api.example.test/cb?postgres%3A%2F%2Fu%3ASEC_NOEQ_3%40db&ok=1'))
        .toBe('https://api.example.test/cb?<redacted>&ok=1');
      expect(scrubTraceArtifactText('https://api.example.test/cb?verbose&ok=1'))
        .toBe('https://api.example.test/cb?verbose&ok=1');
    });

    it('redacts sensitive URL fragments wholesale while preserving benign fragments', () => {
      const sensitiveFragments = [
        'https://app.example.test/cb#access_token=SEC_FRAG_1&state=abc',
        'https://app.example.test/cb#access_token%3DSEC_FRAG_2',
        'https://app.example.test/cb#Bearer%2520SEC_FRAG_3',
        'https://app.example.test/cb#postgres%3A%2F%2Fu%3ASEC_FRAG_4%40db',
        'https://app.example.test/cb#-----BEGIN%20PRIVATE%20KEY-----%0ASEC_FRAG_5',
        'https://app.example.test/cb#https%3A%2F%2Fuser%3ASEC_FRAG_6%40internal.test',
      ];
      for (const url of sensitiveFragments) {
        expect(scrubTraceArtifactText(url), url).toBe('https://app.example.test/cb#<redacted>');
      }

      const benign = 'https://app.example.test/docs?page=2&lang=en#section-overview';
      expect(scrubTraceArtifactText(benign)).toBe(benign);
    });

    it('bounds recursion depth on deeply nested URLs without blowing up latency', () => {
      let nested = 'https://inner.example.test/cb?token=SEC_DEEP_NEST';
      for (let i = 0; i < 6; i++) {
        nested = `https://hop${i}.example.test/r?next=${encodeURIComponent(nested)}`;
      }
      const t0 = performance.now();
      const out = scrubTraceArtifactText(nested);
      const elapsedMs = performance.now() - t0;
      expect(out).toBe('https://hop5.example.test/r?next=<redacted>');
      expect(elapsedMs).toBeLessThan(200);
    });
  });

  describe('5. scrubCookieHeaders & firstSerializedLineEnd: CRLF obs-fold and cross-field JSON safety', () => {
    it('scrubs CRLF-folded Cookie continuation lines (space and tab) across 1x and 2x JSON', () => {
      for (const layers of [1, 2]) {
        const spaceFolded = {
          headers: 'Host: api.example.test\r\nCookie: a=SEC_CRLF_SP_1;\r\n b=SEC_CRLF_SP_2\r\nX-Trace: KEEP_SP',
          after: 'KEEP_SIB_SP',
        };
        const outSp = scrubTraceArtifactText(stringifyLayers(spaceFolded, layers));
        expect(outSp).not.toContain('SEC_CRLF_SP_1');
        expect(outSp).not.toContain('SEC_CRLF_SP_2');
        const parsedSp = parseLayers(outSp, layers) as { headers: string; after: string };
        expect(parsedSp.headers).toContain('X-Trace: KEEP_SP');
        expect(parsedSp.after).toBe('KEEP_SIB_SP');

        const tabFolded = {
          headers: 'Host: api.example.test\r\nCookie: a=SEC_CRLF_TB_1;\r\n\tb=SEC_CRLF_TB_2\r\nX-Trace: KEEP_TB',
          after: 'KEEP_SIB_TB',
        };
        const outTb = scrubTraceArtifactText(stringifyLayers(tabFolded, layers));
        expect(outTb).not.toContain('SEC_CRLF_TB_1');
        expect(outTb).not.toContain('SEC_CRLF_TB_2');
        const parsedTb = parseLayers(outTb, layers) as { headers: string; after: string };
        expect(parsedTb.headers).toContain('X-Trace: KEEP_TB');
        expect(parsedTb.after).toBe('KEEP_SIB_TB');
      }
    });

    it('never scans past the enclosing string close into a later JSON field containing newlines', () => {
      for (const layers of [1, 2]) {
        const payload = {
          headers: 'Host: api.example.test\nCookie: session=SEC_CROSS_1',
          note: 'line1\nline2',
          nested: { detail: 'row1\r\nrow2' },
        };
        const out = scrubTraceArtifactText(stringifyLayers(payload, layers));
        expect(out).not.toContain('SEC_CROSS_1');
        const parsed = parseLayers(out, layers) as { headers: string; note: string; nested: { detail: string } };
        expect(parsed.headers).toBe('Host: api.example.test\n<redacted>');
        expect(parsed.note).toBe('line1\nline2');
        expect(parsed.nested).toEqual({ detail: 'row1\r\nrow2' });
      }

      // Combined: CRLF-folded Cookie as the last header in a string, followed by another field with CRLF.
      const combined = JSON.stringify({
        headers: 'Host: api.example.test\r\nCookie: a=SEC_COMB_1;\r\n b=SEC_COMB_2',
        note: 'first\r\nsecond',
      });
      const outCombined = scrubTraceArtifactText(combined);
      expect(outCombined).not.toContain('SEC_COMB_1');
      expect(outCombined).not.toContain('SEC_COMB_2');
      expect(JSON.parse(outCombined)).toEqual({
        headers: 'Host: api.example.test\r\n<redacted>',
        note: 'first\r\nsecond',
      });
    });

    it('stays linear when many serialized Cookie headers share one enclosing JSON string', () => {
      const count = 1_500;
      const body = ('Host: a\nCookie: s=SEC_MANY_COOK\n').repeat(count) + 'X-End: KEEP_END';
      const input = JSON.stringify({ headers: body, note: 'keep\nthis' });
      const t0 = performance.now();
      const out = scrubTraceArtifactText(input);
      const elapsedMs = performance.now() - t0;
      expect(out).not.toContain('SEC_MANY_COOK');
      const parsed = JSON.parse(out) as { headers: string; note: string };
      expect(parsed.headers).toContain('X-End: KEEP_END');
      expect(parsed.note).toBe('keep\nthis');
      expect(elapsedMs).toBeLessThan(200);
    });
  });
});
