import { generateKeyPairSync } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  captureOncallTraceInput, clearOncallTraceInputs, ensureSessionOncallTraceDir, recordOncallTraceTurn,
} from '../src/services/oncall-trace.js';
import { encodeTraceArtifact } from '../src/services/oncall-trace-artifact.js';
import { isTraceSecretKey, scrubTraceArtifactText } from '../src/services/oncall-trace-scrub.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';

function collectFilesRecursive(root: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) results.push(...collectFilesRecursive(full));
    else if (stat.isFile()) results.push(full);
  }
  return results;
}

describe('oncall-trace-scrub #4810 boundaries', () => {
  describe('1. Cookie / Set-Cookie headers, JSON keys, and session sub-keys', () => {
    it('redacts full Cookie and Set-Cookie HTTP header values while preserving header names', () => {
      const req = [
        'GET /v1/orders HTTP/1.1',
        'Host: api.example.test',
        'Cookie: sessionid=SEC_COOK_1; sid=SEC_SID_1; csrftoken=SEC_CSRF_1',
        'User-Agent: curl/8.5.0',
      ].join('\n');
      const scrubbedReq = scrubTraceArtifactText(req);
      expect(scrubbedReq).toContain('Host: api.example.test');
      expect(scrubbedReq).toContain('Cookie: <redacted>');
      expect(scrubbedReq).toContain('User-Agent: curl/8.5.0');
      expect(scrubbedReq).not.toContain('SEC_COOK_1');
      expect(scrubbedReq).not.toContain('SEC_SID_1');
      expect(scrubbedReq).not.toContain('SEC_CSRF_1');

      const res = [
        'HTTP/1.1 200 OK',
        'Set-Cookie: session_id=SEC_SET_1; Path=/; HttpOnly; Secure',
        'Set-Cookie: JSESSIONID=SEC_JSESS_HDR; SameSite=Strict',
        'Content-Type: application/json',
      ].join('\n');
      const scrubbedRes = scrubTraceArtifactText(res);
      expect(scrubbedRes).toContain('Set-Cookie: <redacted>');
      expect(scrubbedRes).toContain('Content-Type: application/json');
      expect(scrubbedRes).not.toContain('SEC_SET_1');
      expect(scrubbedRes).not.toContain('SEC_JSESS_HDR');

      // Cookie / Set-Cookie header lines embedded inside a JSON string value must
      // redact only the header value while keeping surrounding headers and JSON valid.
      const embeddedHeaders = JSON.stringify({
        raw: 'Host: api.example.test\nCookie: a=SEC_EMB_1; b=SEC_EMB_2\nX-Trace: KEEP_TRACE',
        after: 'KEEP_SIBLING',
      });
      const scrubbedEmbedded = scrubTraceArtifactText(embeddedHeaders);
      expect(scrubbedEmbedded).not.toContain('SEC_EMB_1');
      expect(scrubbedEmbedded).not.toContain('SEC_EMB_2');
      expect(scrubbedEmbedded).toContain('X-Trace: KEEP_TRACE');
      expect(scrubbedEmbedded).toContain('KEEP_SIBLING');
      expect(() => JSON.parse(scrubbedEmbedded)).not.toThrow();

      // Shell curl -H "Cookie: ..." must keep the closing quote and URL intact.
      const curlHdr = scrubTraceArtifactText('curl -H "Cookie: sessionid=SEC_CH_1; sid=SEC_CH_2" https://api.example.test/v1');
      expect(curlHdr).toBe('curl -H "<redacted>" https://api.example.test/v1');
    });

    it('redacts cookie / set-cookie / setCookie JSON keys and object fields while keeping JSON valid', () => {
      const payload = JSON.stringify({
        cookie: 'sessionid=SEC_OBJ_1; sid=SEC_OBJ_2',
        'set-cookie': 'phpsessid=SEC_OBJ_3; HttpOnly',
        setCookie: 'csrftoken=SEC_OBJ_4; Path=/',
        headers: {
          Cookie: 'a=SEC_OBJ_5; b=SEC_OBJ_6',
          'Set-Cookie': ['c=SEC_OBJ_7; HttpOnly', 'd=SEC_OBJ_8; Secure'],
          Host: 'api.example.test',
        },
        ok: true,
      });

      const scrubbed = scrubTraceArtifactText(payload);
      const parsed = JSON.parse(scrubbed) as Record<string, unknown>;
      expect(parsed.cookie).toBe('<redacted>');
      expect(parsed['set-cookie']).toBe('<redacted>');
      expect(parsed.setCookie).toBe('<redacted>');
      expect(parsed.ok).toBe(true);
      expect(parsed.headers).toEqual({
        Cookie: '<redacted>',
        'Set-Cookie': '<redacted>',
        Host: 'api.example.test',
      });
      for (let i = 1; i <= 8; i++) {
        expect(scrubbed).not.toContain(`SEC_OBJ_${i}`);
      }

      const artifact = encodeTraceArtifact({ schemaVersion: 1, kind: 'headers' }, {
        headers: {
          cookie: 'sid=SEC_ART_1',
          'set-cookie': ['sid=SEC_ART_2; HttpOnly'],
          setCookie: 'sid=SEC_ART_3',
          host: 'api.example.test',
        },
      });
      const parsedArtifact = JSON.parse(artifact) as { headers: Record<string, unknown> };
      expect(parsedArtifact.headers).toEqual({
        cookie: '<redacted>',
        'set-cookie': '<redacted>',
        setCookie: '<redacted>',
        host: 'api.example.test',
      });
      expect(artifact).not.toContain('SEC_ART_');
    });

    it('detects standalone cookie session sub-keys including jsessionid, phpsessid, csrftoken without false positives', () => {
      const secretKeys = [
        'cookie', 'set-cookie', 'setCookie',
        'sessionid', 'session_id', 'sessionId', 'sid',
        'jsessionid', 'JSESSIONID', 'phpsessid', 'PHPSESSID',
        'aspsessionid', 'sessid', 'sess_id', 'phpSessId',
        'csrftoken', 'csrf_token', 'xsrf_token', 'requestJsessionid',
      ];
      for (const key of secretKeys) {
        expect(isTraceSecretKey(key), `expected secret key: ${key}`).toBe(true);
      }

      const benignKeys = [
        'consider', 'inside', 'outside', 'beside', 'preside', 'reside', 'side',
        'session_count', 'sessionCount', 'obsessionId', 'assessId', 'possessId',
        'processId', 'accessId', 'hasid', 'statusid', 'host', 'path',
      ];
      for (const key of benignKeys) {
        expect(isTraceSecretKey(key), `expected non-secret key: ${key}`).toBe(false);
      }

      const assignments = [
        ['sessionid=SEC_SUB_1', 'SEC_SUB_1', 'sessionid=<redacted>'],
        ['session_id: SEC_SUB_2', 'SEC_SUB_2', 'session_id: <redacted>'],
        ['sid: SEC_SUB_3', 'SEC_SUB_3', 'sid: <redacted>'],
        ['jsessionid=SEC_SUB_4', 'SEC_SUB_4', 'jsessionid=<redacted>'],
        ['JSESSIONID: SEC_SUB_5', 'SEC_SUB_5', 'JSESSIONID: <redacted>'],
        ['phpsessid=SEC_SUB_6', 'SEC_SUB_6', 'phpsessid=<redacted>'],
        ['PHPSESSID=SEC_SUB_7', 'SEC_SUB_7', 'PHPSESSID=<redacted>'],
        ['aspsessionid=SEC_SUB_8', 'SEC_SUB_8', 'aspsessionid=<redacted>'],
        ['sess_id=SEC_SUB_9', 'SEC_SUB_9', 'sess_id=<redacted>'],
        ['csrftoken=SEC_SUB_10', 'SEC_SUB_10', 'csrftoken=<redacted>'],
        ['csrf_token=SEC_SUB_11', 'SEC_SUB_11', 'csrf_token=<redacted>'],
      ] as const;

      for (const [input, secret, expected] of assignments) {
        const out = scrubTraceArtifactText(input);
        expect(out).toBe(expected);
        expect(out).not.toContain(secret);
      }

      // Matrix URL & curl cookie flags
      expect(scrubTraceArtifactText('https://app.example.test/orders;jsessionid=SEC_MAT_1?page=2'))
        .toBe('https://app.example.test/orders;jsessionid=<redacted>?page=2');
      const curlB = scrubTraceArtifactText('curl -b "jsessionid=SEC_CURL_1; phpsessid=SEC_CURL_2" https://api.example.test/v1');
      expect(curlB).not.toContain('SEC_CURL_1');
      expect(curlB).not.toContain('SEC_CURL_2');
      expect(curlB).toContain('https://api.example.test/v1');

      // Plural list carriers seal comma-assigned siblings; singular keeps quoted siblings
      expect(scrubTraceArtifactText('jsessionids=one,two="SEC_PLURAL_J"')).not.toContain('SEC_PLURAL_J');
      expect(scrubTraceArtifactText('PHPSESSIDs=one,two="SEC_PLURAL_P"')).not.toContain('SEC_PLURAL_P');
      expect(scrubTraceArtifactText('jsessionid="SEC_SCALAR_J",after="KEEP_PUBLIC"'))
        .toBe('jsessionid="<redacted>",after="KEEP_PUBLIC"');

      // Negative false-positive assertions on ordinary assignments & prose
      expect(scrubTraceArtifactText('consider=1 inside=2 session_count=5 sessionCount=9'))
        .toBe('consider=1 inside=2 session_count=5 sessionCount=9');
      expect(scrubTraceArtifactText('I like cookies and cookie dough; consider inside session_count'))
        .toBe('I like cookies and cookie dough; consider inside session_count');
    });

    it('covers separator variants, canonical ASP names, and leading-underscore keys', () => {
      // Separators/case variants of the compact prefixed stems normalize to a
      // stem segment plus an `id` segment.
      const variantKeys = [
        'jsession_id', 'JSESSION_ID', 'jsession-id', 'jsession.id', 'Jsession_Id',
        'phpsess_id', 'PHPSESS_ID', 'phpsess-id', 'phpsess.id',
        'aspsession_id', 'ASPSESSION_ID', 'aspsession-id',
        // Leading underscore is a legal key start the assignment scanner must reach.
        '_session_id', '_jsessionid', '_api_key', '_token', '_password',
      ];
      for (const key of variantKeys) {
        expect(isTraceSecretKey(key), `expected secret key: ${key}`).toBe(true);
      }

      // Classic ASP wire cookie names are the case-sensitive canonical shape
      // `ASPSESSIONID` + exactly 8 uppercase/digit random chars.
      const canonicalAspKeys = ['ASPSESSIONIDQSTQBSCD', 'ASPSESSIONIDASDCDRDD', 'ASPSESSIONIDACCRDTDB'];
      for (const key of canonicalAspKeys) {
        expect(isTraceSecretKey(key), `expected canonical ASP cookie: ${key}`).toBe(true);
      }

      // Exact-stem / canonical-shape matching must not classify near-miss
      // ordinary identifiers or config keys.
      const nearMissKeys = [
        'jsessionTimeout', 'jsessionName', 'myjsession', 'phpsessional', 'phpsession',
        'aspsessionally', 'sessionalId', 'sessional_id', 'obsession_id', 'assess_id',
        'possess_id', 'consider_id', '_id',
        // Compact lowercase `aspsessionid` + English config suffix is not the
        // canonical uppercase wire name and must stay visible (review P2).
        'aspsessionidtimeout', 'aspsessionidlength', 'aspsessionidencoding',
        'aspsessionidenabled',
        // Feature-gating switch keys keep their shared-classifier exemption even
        // when underscore wrappers reach the raw assignment scanner (review P3).
        '_feature_key', '_featureKey', '__feature_key__',
      ];
      for (const key of nearMissKeys) {
        expect(isTraceSecretKey(key), `expected non-secret key: ${key}`).toBe(false);
      }

      const assignments: Array<[string, string]> = [
        ['jsession_id=SEC_V_1', 'SEC_V_1'],
        ['JSESSION_ID: SEC_V_2', 'SEC_V_2'],
        ['phpsess-id=SEC_V_3', 'SEC_V_3'],
        ['ASPSESSIONIDQSTQBSCD=SEC_V_4', 'SEC_V_4'],
        ['{"ASPSESSIONIDQSTQBSCD":"SEC_V_5"}', 'SEC_V_5'],
        ['_api_key=SEC_V_6', 'SEC_V_6'],
        ['_token: SEC_V_7', 'SEC_V_7'],
        ['_session_id=SEC_V_8', 'SEC_V_8'],
      ];
      for (const [input, secret] of assignments) {
        const out = scrubTraceArtifactText(input);
        expect(out, `expected ${input} to be scrubbed`).not.toContain(secret);
      }

      // Ordinary config values must survive the narrowed rules.
      expect(scrubTraceArtifactText('_feature_key=lark.suite.demo.foo'))
        .toBe('_feature_key=lark.suite.demo.foo');
      expect(scrubTraceArtifactText('aspsessionidtimeout=30'))
        .toBe('aspsessionidtimeout=30');
      expect(scrubTraceArtifactText('aspsessionidencoding=UTF-8'))
        .toBe('aspsessionidencoding=UTF-8');

      // A singular canonical-ASP scalar must still release a quoted JSON sibling.
      const siblingOut = scrubTraceArtifactText('{"ASPSESSIONIDQSTQBSCD":"SEC_V_9","after":"KEEP_V"}');
      expect(siblingOut).not.toContain('SEC_V_9');
      expect(siblingOut).toContain('KEEP_V');
    });

    it('unwraps underscore-wrapped canonical ASP names across raw, JSON, URL, and artifacts', () => {
      // A wrapper must not make the case-sensitive canonical ASP rule miss while
      // the segment/shared classifiers see the inner key (review R2 P2).
      const wrappedKeys = ['_ASPSESSIONIDQSTQBSCD', '__ASPSESSIONIDQSTQBSCD__', 'ASPSESSIONIDQSTQBSCD_'];
      for (const key of wrappedKeys) {
        expect(isTraceSecretKey(key), `expected wrapped ASP key secret: ${key}`).toBe(true);
      }

      const secret = 'WRAP_SECRET_R3';
      for (const key of wrappedKeys) {
        const raw = `${key}=${secret}`;
        const json = JSON.stringify({ [key]: secret });
        const url = `https://example.test/p?a=1&${key}=${secret}&b=2`;
        for (const input of [raw, json, url]) {
          const out = scrubTraceArtifactText(input);
          expect(out, `expected scrubbed: ${input}`).not.toContain(secret);
        }
      }

      // Structured artifact encoder redacts the value via the same key classifier.
      const artifact = encodeTraceArtifact({ schemaVersion: 1, kind: 'headers' }, {
        headers: { _ASPSESSIONIDQSTQBSCD: secret, keep: 'PUBLIC_WRAP' },
      });
      expect(artifact).not.toContain(secret);
      expect(artifact).toContain('PUBLIC_WRAP');
      const parsed = JSON.parse(artifact) as { headers: Record<string, string> };
      expect(parsed.headers._ASPSESSIONIDQSTQBSCD).toBe('<redacted>');

      // Wrappers must not resurrect the ordinary-config / feature exemptions.
      expect(isTraceSecretKey('_aspsessionidtimeout')).toBe(false);
      expect(isTraceSecretKey('_feature_key')).toBe(false);

      // The unwrapped classification also keeps the trace-owned `botmux_*`
      // family reachable behind an underscore wrapper.
      expect(isTraceSecretKey('_botmux_scrub_probe')).toBe(true);
      expect(scrubTraceArtifactText('_botmux_scrub_probe=BOTMUX_WRAP_SECRET')).not.toContain('BOTMUX_WRAP_SECRET');
    });
  });

  describe('2. Non-http(s) scheme URI userinfo credentials', () => {
    it('scrubs passwords across arbitrary URI schemes while preserving scheme, host, port, and path', () => {
      const cases: Array<[string, string, string]> = [
        ['ssh://deploy:SEC_SSH_PW@git.example.test/org/repo.git', 'SEC_SSH_PW', 'ssh://deploy:<redacted>@git.example.test/org/repo.git'],
        ['ssh://deploy:SEC_SSH_PORT@git.example.test:2222/org/repo.git', 'SEC_SSH_PORT', 'ssh://deploy:<redacted>@git.example.test:2222/org/repo.git'],
        ['git://ci-user:SEC_GIT_TOK@git.example.test/team/app.git', 'SEC_GIT_TOK', 'git://ci-user:<redacted>@git.example.test/team/app.git'],
        ['ftp://mirror:SEC_FTP_PW@files.example.test/pub/archive.tar.gz', 'SEC_FTP_PW', 'ftp://mirror:<redacted>@files.example.test/pub/archive.tar.gz'],
        ['postgres://admin:SEC_PG_PW@db.internal:5432/app?sslmode=require', 'SEC_PG_PW', 'postgres://admin:<redacted>@db.internal:5432/app?sslmode=require'],
        ['redis://:SEC_REDIS_PW@127.0.0.1:6379/0', 'SEC_REDIS_PW', 'redis://:<redacted>@127.0.0.1:6379/0'],
        ['mongodb+srv://appuser:SEC_MONGO_PW@cluster0.example.test/prod?retryWrites=true', 'SEC_MONGO_PW', 'mongodb+srv://appuser:<redacted>@cluster0.example.test/prod?retryWrites=true'],
        ['foo+bar://svc:SEC_CUSTOM_PW@service.example.test/v2/items', 'SEC_CUSTOM_PW', 'foo+bar://svc:<redacted>@service.example.test/v2/items'],
        ['myscheme://user:p@ss:word@host.example.test/path', 'p@ss:word', 'myscheme://user:<redacted>@host.example.test/path'],
      ];

      for (const [input, secret, expected] of cases) {
        const out = scrubTraceArtifactText(input);
        expect(out).toBe(expected);
        expect(out).not.toContain(secret);
      }
    });

    it('does not mangle emails, SCP-like git remotes, or passwordless ssh:// URIs', () => {
      const benign = [
        'Contact alice@example.com for details',
        'git clone git@github.com:org/repo.git',
        'ssh://git@github.com/org/repo',
        'ssh://git@github.com:22/org/repo',
      ];
      for (const text of benign) {
        expect(scrubTraceArtifactText(text)).toBe(text);
      }
    });
  });

  describe('3. PEM private key blocks', () => {
    it('scrubs multi-line, JSON-escaped, and truncated private key blocks across PEM/PGP types', () => {
      const labels = [
        'PRIVATE KEY',
        'RSA PRIVATE KEY',
        'EC PRIVATE KEY',
        'OPENSSH PRIVATE KEY',
        'ENCRYPTED PRIVATE KEY',
        'DSA PRIVATE KEY',
        'PGP PRIVATE KEY BLOCK',
      ];
      for (const label of labels) {
        const secretBody = `BODY_${label.replace(/\s+/g, '_')}_SECRET`;
        const pem = `before\n-----BEGIN ${label}-----\n${secretBody}\n-----END ${label}-----\nafter`;
        const out = scrubTraceArtifactText(pem);
        expect(out).toBe('before\n<redacted>\nafter');
        expect(out).not.toContain(secretBody);

        // Escaped \n single-line JSON-encoded block preserves JSON validity and siblings
        const jsonSingle = JSON.stringify({
          pem: `-----BEGIN ${label}-----\n${secretBody}\n-----END ${label}-----`,
          host: 'node-01.example.test',
        });
        const outJson = scrubTraceArtifactText(jsonSingle);
        expect(outJson).not.toContain(secretBody);
        expect(JSON.parse(outJson)).toEqual({ pem: '<redacted>', host: 'node-01.example.test' });
      }

      // Truncated / unclosed PEM private key headers fail closed to EOF
      const truncated = 'prefix\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\nTRUNCATED_SECRET_TAIL';
      const outTrunc = scrubTraceArtifactText(truncated);
      expect(outTrunc).toBe('prefix\n<redacted>');
      expect(outTrunc).not.toContain('TRUNCATED_SECRET_TAIL');
    });

    it('preserves harmless PUBLIC KEY and CERTIFICATE PEM blocks', () => {
      const pubKey = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----';
      const rsaPub = '-----BEGIN RSA PUBLIC KEY-----\nMIIBCgKCAQEAtestpublickey\n-----END RSA PUBLIC KEY-----';
      const cert = '-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIBAgIJALaTestCert\n-----END CERTIFICATE-----';
      const pgpPub = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQINBFTestPublicBlock\n-----END PGP PUBLIC KEY BLOCK-----';

      expect(scrubTraceArtifactText(pubKey)).toBe(pubKey);
      expect(scrubTraceArtifactText(rsaPub)).toBe(rsaPub);
      expect(scrubTraceArtifactText(cert)).toBe(cert);
      expect(scrubTraceArtifactText(pgpPub)).toBe(pgpPub);
    });
  });

  describe('4. Real oncall-trace disk writer E2E', () => {
    let dir: string;
    let bot: BotConfig;
    let session: Parameters<typeof ensureSessionOncallTraceDir>[0]['session'];
    let protection: ProtectedResultStore;
    let transcript: string;
    const start = new Date(2026, 11, 7, 8, 9, 10);
    const later = new Date(2026, 11, 7, 8, 12, 30);

    beforeEach(() => {
      __testOnly_resetBotRegistry();
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oncall-scrub-e2e-')));
      const workingDir = join(dir, 'project');
      const traceDir = join(dir, 'trace');
      mkdirSync(workingDir);
      mkdirSync(traceDir);
      const configPath = join(dir, 'bots.json');
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: 'cli_oncall_scrub_e2e',
        larkAppSecret: 'fixture-app-secret',
        cliId: 'claude-code',
        defaultOncall: { enabled: true, workingDir, traceDir },
        oncallChats: [{ chatId: 'oc_scrub_e2e', workingDir }],
      }]));
      vi.stubEnv('BOTS_CONFIG', configPath);
      vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
      [bot] = loadBotConfigs();
      registerBot(bot);
      session = {
        sessionId: 'scrub-e2e-session-01',
        chatId: 'oc_scrub_e2e',
        chatType: 'group',
        title: 'Investigate db auth',
        chatDisplayName: 'Ops Scrub E2E',
        createdAt: start.toISOString(),
        cliId: bot.cliId,
        cliSessionId: 'native-scrub-e2e-fixture',
        workingDir,
        scope: 'thread',
        rootMessageId: 'om_root_scrub',
        status: 'active',
      };
      protection = new ProtectedResultStore(dir);
      const project = workingDir.replace(/[^A-Za-z0-9-]/g, '-');
      transcript = join(homedir(), '.claude', 'projects', project, `${session.cliSessionId}.jsonl`);
    });

    afterEach(() => {
      if (session) clearOncallTraceInputs(session.sessionId);
      if (transcript) rmSync(dirname(transcript), { recursive: true, force: true });
      if (dir) rmSync(dir, { recursive: true, force: true });
      __testOnly_resetBotRegistry();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('scrubs Cookie/Set-Cookie, non-http(s) URIs, and a real generated PEM private key across inputs/, tools/, and events.jsonl on disk', async () => {
      // Use two independent keypairs so the SEC1 private key's embedded public
      // point bytes cannot overlap with the unrelated public key fixture.
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const realPrivatePem = privateKey.export({ type: 'sec1', format: 'pem' }).toString().trim();
      const realPublicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
      const privateBodyLines = realPrivatePem
        .split('\n')
        .filter(line => line.length > 0 && !line.startsWith('-----'));
      const publicBodyLines = realPublicPem
        .split('\n')
        .filter(line => line.length > 0 && !line.startsWith('-----'));
      expect(privateBodyLines.length).toBeGreaterThan(0);
      expect(publicBodyLines.length).toBeGreaterThan(0);

      const cookieSecret = 'SESS_COOKIE_E2E_9f8e7d6c';
      const setCookieSecret = 'SET_COOKIE_E2E_5a4b3c2d';
      const jsessionSecret = 'JSESS_E2E_1a2b3c4d';
      const phpsessSecret = 'PHPSESS_E2E_4d3c2b1a';
      const pgSecret = 'PG_PASS_E2E_7x8y9z';
      const sshSecret = 'SSH_PASS_E2E_3m4n5p';
      const redisSecret = 'REDIS_PASS_E2E_6q7r8s';

      const tracePath = ensureSessionOncallTraceDir({
        bot, session, protection, model: 'model-fixture', now: start,
      });
      expect(tracePath).toBeDefined();
      session.oncallTraceDir = tracePath!;
      session.oncallTraceRoot = dirname(dirname(tracePath!));

      const dispatchPrompt = [
        'Debug auth failure for alice@example.com with consider=1 session_count=5',
        `Cookie: sessionid=${cookieSecret}; jsessionid=${jsessionSecret}`,
        `Standalone: phpsessid=${phpsessSecret}`,
        `DB: postgres://admin:${pgSecret}@db.internal:5432/app`,
        `Key material:\n${realPrivatePem}`,
        `Public cert key:\n${realPublicPem}`,
      ].join('\n');

      captureOncallTraceInput(session, 'turn-scrub-e2e-1', dispatchPrompt, 1);

      mkdirSync(dirname(transcript), { recursive: true });
      const entries = [
        {
          type: 'user',
          timestamp: start.toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: dispatchPrompt }] },
        },
        {
          type: 'assistant',
          timestamp: later.toISOString(),
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_e2e_1',
                name: 'Bash',
                input: {
                  command: [
                    `psql postgres://admin:${pgSecret}@db.internal:5432/app`,
                    `git ls-remote ssh://deploy:${sshSecret}@git.example.test/org/repo.git`,
                    `redis-cli -u redis://:${redisSecret}@127.0.0.1:6379/0 PING`,
                    'git ls-remote ssh://git@github.com/org/repo',
                  ].join(' && '),
                  headers: {
                    Cookie: `sessionid=${cookieSecret}; sid=SID_E2E_OBJ`,
                    'Set-Cookie': `session_id=${setCookieSecret}; Path=/; HttpOnly`,
                    setCookie: `jsessionid=${jsessionSecret}; Secure`,
                    Host: 'api.example.test',
                  },
                },
              },
            ],
          },
        },
        {
          type: 'user',
          timestamp: later.toISOString(),
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_e2e_1',
                content: [
                  'HTTP/1.1 200 OK',
                  `Set-Cookie: session_id=${setCookieSecret}; HttpOnly; Secure`,
                  'X-Host: api.example.test',
                  realPrivatePem,
                  realPublicPem,
                ].join('\n'),
              },
            ],
          },
        },
        {
          type: 'assistant',
          timestamp: later.toISOString(),
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: `Checked db.internal/app and api.example.test for alice@example.com.\nSet-Cookie: session_id=${setCookieSecret}\n${realPublicPem}`,
              },
            ],
          },
        },
      ];
      appendFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');

      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'turn-scrub-e2e-1', dispatchAttempt: 1, senderOpenId: 'ou_sender', status: 'completed' },
      });

      const inputsDir = join(tracePath!, 'inputs');
      const toolsDir = join(tracePath!, 'tools');
      const eventsFile = join(tracePath!, 'events.jsonl');
      expect(existsSync(inputsDir)).toBe(true);
      expect(existsSync(toolsDir)).toBe(true);
      expect(existsSync(eventsFile)).toBe(true);

      const inputFiles = readdirSync(inputsDir);
      const toolFiles = readdirSync(toolsDir);
      expect(inputFiles.length).toBeGreaterThanOrEqual(1);
      expect(toolFiles.length).toBeGreaterThanOrEqual(1);

      const allFiles = collectFilesRecursive(tracePath!);
      expect(allFiles.length).toBeGreaterThanOrEqual(4); // meta.json, events.jsonl, inputs/*, tools/*

      const forbiddenSecrets = [
        cookieSecret,
        setCookieSecret,
        jsessionSecret,
        phpsessSecret,
        'SID_E2E_OBJ',
        pgSecret,
        sshSecret,
        redisSecret,
        ...privateBodyLines,
      ];

      let combinedDiskContent = '';
      for (const filePath of allFiles) {
        const raw = readFileSync(filePath, 'utf8');
        combinedDiskContent += raw + '\n';
        for (const secret of forbiddenSecrets) {
          expect(raw, `secret leaked in ${filePath}: ${secret}`).not.toContain(secret);
        }
      }

      // Verify non-secret context survived intact across disk artifacts
      expect(combinedDiskContent).toContain('db.internal:5432/app');
      expect(combinedDiskContent).toContain('git.example.test/org/repo.git');
      expect(combinedDiskContent).toContain('ssh://git@github.com/org/repo');
      expect(combinedDiskContent).toContain('alice@example.com');
      expect(combinedDiskContent).toContain('consider=1');
      expect(combinedDiskContent).toContain('session_count=5');
      expect(combinedDiskContent).toContain('Cookie');
      expect(combinedDiskContent).toContain('Set-Cookie');
      expect(combinedDiskContent).toContain('-----BEGIN PUBLIC KEY-----');
      expect(combinedDiskContent).toContain(publicBodyLines[0]!);
    });
  });

  describe('5. Linear-time ReDoS safety', () => {
    it('completes adversarial 50KB repeated-delimiter inputs in under 200ms', () => {
      const adversarialCases: Array<[string, string, (out: string) => void]> = [
        [
          'uri-50k-no-at',
          'a://b:' + 'x'.repeat(50_000),
          (out) => expect(out.length).toBe(50_006),
        ],
        [
          'uri-50k-colons',
          'a://' + ':'.repeat(50_000),
          (out) => expect(out.length).toBe(50_004),
        ],
        [
          'pem-50k-truncated',
          '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(50_000),
          (out) => expect(out).toBe('<redacted>'),
        ],
        [
          'pem-50k-dashes',
          '-'.repeat(50_000) + 'BEGIN PRIVATE KEY',
          (out) => expect(out).toBe('<redacted>'),
        ],
        [
          'cookie-5k-pairs',
          'Cookie: ' + 'a=b; '.repeat(5_000),
          (out) => expect(out).toBe('Cookie: <redacted>'),
        ],
      ];

      for (const [label, input, verify] of adversarialCases) {
        const t0 = performance.now();
        const out = scrubTraceArtifactText(input);
        const elapsedMs = performance.now() - t0;
        verify(out);
        expect(elapsedMs, `${label} took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(200);
      }
    });
  });
});
