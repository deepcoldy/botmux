import { describe, it, expect } from 'vitest';
import { scrubSecrets, safeScrubAndTruncate } from '../src/services/insight/scrub.js';

describe('insight scrub', () => {
  it('redacts key=value and spaced KEY = value', () => {
    expect(scrubSecrets('run deploy with token=abc123 done')).toBe('run deploy with token=<redacted> done');
    expect(scrubSecrets('API_KEY = supersecret')).toBe('API_KEY=<redacted>');
    expect(scrubSecrets('password: hunter2')).toBe('password:<redacted>');
  });

  it('redacts --flag value and url query', () => {
    expect(scrubSecrets('pnpm test --token SECRETVAL')).toBe('pnpm test --token <redacted>');
    expect(scrubSecrets('curl https://x.test?sig=abc')).toBe('curl https://x.test?<redacted>');
  });

  it.each([
    'token=<KEY>',
    'token=<UID>',
    '--token <KEY>',
    '--token <your_token>',
    'api_key=<FG名称>',
    '--api-key <FG名称>',
    'OPENAI_API_KEY=<KEY>',
  ])('preserves the whole placeholder in %s', text => {
    expect(scrubSecrets(text)).toBe(text);
  });

  it.each([
    ['token=<KEY>suffix', 'token=<redacted>'],
    ['--token <KEY>suffix', '--token <redacted>'],
    ['--token abc123secret', '--token <redacted>'],
    ['--api-key sk-fixture123456', '--api-key <redacted>'],
    ['--secret-key abc123secret', '--secret-key <redacted>'],
    ['--access-key abc123secret', '--access-key <redacted>'],
    ['--ssh-key abc123secret', '--ssh-key <redacted>'],
    ['--feature-key sk-fixture123456', '--feature-key <redacted>'],
    ['token=<sk-fixture123456>', 'token=<redacted>'],
  ])('still redacts credentials in %s', (text, expected) => {
    expect(scrubSecrets(text)).toBe(expected);
  });

  it.each([
    ['AWS_SECRET_ACCESS_KEY=', 'ExampleAccessKeyMaterialForTests01234567'],
    ['LARK_APP_SECRET=', '0123456789abcdef0123456789abcdef'],
    ['OPENAI_API_KEY=', 'abcdefghijklmnop123456'],
    ['BOTMUX_CUSTOM=', 'abcdefghijklmnop123456'],
    ['--token ', 'abcdefghijklmnop123456'],
    ['STRIPE_SECRET_KEY=', 'sk_live_abcdefghijklmnop123456'],
    ['token=', 'abcdefghijklmnop_qrstuvwxyz123456'],
    ['token=', 'abcdefghijklmnop-qrstuvwxyz123456'],
    ['token=', 'abcdefghijklmnop.qrstuvwxyz123456'],
    ['api_key=', 'aB3dE9fG2hI4jK6l'],
    ['--token ', 'abcdefghijklmnopqrs'],
  ])('still redacts an opaque credential wrapped in angle brackets after %s', (prefix, value) => {
    expect(scrubSecrets(`${prefix}<${value}>`)).toBe(`${prefix}<redacted>`);
  });

  it.each(['feature-key', 'feature_key', 'featureKey'])('preserves public FG names under %s', name => {
    const text = `larkdev fg diagnose --${name} lark.suite.demo.foo ${name}=lark.suite.demo.foo`;
    expect(scrubSecrets(text)).toBe(text);
  });

  it('redacts whole-token secret shapes (sk-, gh*_, github_pat_, JWT)', () => {
    expect(scrubSecrets('here sk-abcdefghijklmnop tail')).toBe('here <redacted> tail');
    expect(scrubSecrets('ghp_0123456789abcdefghij0123456789')).toBe('<redacted>');
    expect(scrubSecrets('gho_0123456789abcdefghij0123456789')).toBe('<redacted>');
    expect(scrubSecrets('github_pat_0123456789abcdefghij_ABCDEFG')).toBe('<redacted>');
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJ';
    expect(scrubSecrets(`auth ${jwt}`)).toBe('auth <redacted>');
  });

  it('redacts the WHOLE value/flag/query even when very long (no tail leak)', () => {
    // Regression: bounding the value capture ({1,256}) left the secret tail in
    // the output. Trailing captures stay unbounded so the whole value is consumed.
    const longVal = 'a'.repeat(300);
    expect(scrubSecrets(`TOKEN=${longVal}`)).toBe('TOKEN=<redacted>');
    expect(scrubSecrets(`api_key=${longVal} trailing`)).toBe('api_key=<redacted> trailing');
    expect(scrubSecrets(`--token ${'b'.repeat(300)}`)).toBe('--token <redacted>');
    expect(scrubSecrets(`https://x.test?${'c'.repeat(600)}`)).toBe('https://x.test?<redacted>');
    // Even through the display-truncation path the tail must never surface.
    const out = safeScrubAndTruncate(`TOKEN=${longVal}`, 40);
    expect(out.text).not.toMatch(/a{3,}/);
    expect(out.text.startsWith('TOKEN=<redacted>')).toBe(true);
  });

  it('is linear (no ReDoS) on keyword-dense input without a separator', () => {
    // Pre-fix this backtracked quadratically (~2.4s on 80KB) and blocked the
    // single-threaded daemon. Bounded quantifiers make it linear; a generous
    // budget here still catches any quadratic regression (which would be seconds).
    const hostile = 'key'.repeat(80_000); // 240KB of pure keyword runs, no '='/':'
    const t0 = Date.now();
    const out = scrubSecrets(hostile);
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(500);
    expect(out.length).toBe(hostile.length); // nothing matched (no separator)
  });

  it('bounds scrubbed/displayed length and flags truncation', () => {
    const long = `${'a'.repeat(50)} token=abc ${'b'.repeat(50)}`;
    const out = safeScrubAndTruncate(long, 20);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(20);
    expect(out.text.endsWith('…')).toBe(true);
  });

  it('still redacts a secret that sits just past the display max (overscan)', () => {
    // max=10 but the secret is at offset ~12; overscan must scrub it before the
    // tail is dropped so it can never surface even within the truncation buffer.
    const raw = `${'x'.repeat(10)} token=topsecret`;
    const out = safeScrubAndTruncate(raw, 4096); // show enough to see the redaction
    expect(out.text).toContain('token=<redacted>');
    expect(out.text).not.toContain('topsecret');
  });

  it('does not false-positive on words merely containing key/token as a substring', () => {
    const clean = [
      'search-psm-log --keyword <logid>',
      'cmd --keywords foo --keyframe 10 --search-keyword bar',
      'keypoint: check latency',
      'keyword: timeout',
      'tokenizer: cl100k_base',
      'keyboard=us',
      'monkey=banana',
      'API_KEYWORD=abc',
      'searchKeyword=xyz',
    ].join('\n');
    expect(scrubSecrets(clean)).toBe(clean);
  });

  it('still redacts camelCase, snake_case, kebab-case, and common compound secret identifiers', () => {
    expect(scrubSecrets('apiKey=s3cr3t')).toBe('apiKey=<redacted>');
    expect(scrubSecrets('apikey=s3cr3t')).toBe('apikey=<redacted>');
    expect(scrubSecrets('accessToken: tok_123')).toBe('accessToken:<redacted>');
    expect(scrubSecrets('larkAppSecret=shhh')).toBe('larkAppSecret=<redacted>');
    expect(scrubSecrets('clientsecret: shhh')).toBe('clientsecret:<redacted>');
    expect(scrubSecrets('dbPassword=pw123')).toBe('dbPassword=<redacted>');
    expect(scrubSecrets('SSHKey=priv')).toBe('SSHKey=<redacted>');
    expect(scrubSecrets('cmd --api-key VAL --apiKey VAL2 --apikey VAL3')).toBe('cmd --api-key <redacted> --apiKey <redacted> --apikey <redacted>');
    expect(scrubSecrets('cmd --client-secret SEC --auth_token TOK')).toBe('cmd --client-secret <redacted> --auth_token <redacted>');
  });

  it('still scrubs an actual secret appearing right after a skipped non-secret identifier', () => {
    expect(scrubSecrets('keyword: api_key=real_secret')).toBe('keyword: api_key=<redacted>');
    expect(scrubSecrets('search --keyword --token real_token')).toBe('search --keyword --token <redacted>');
  });

  it('stays linear on repeated non-secret keyword assignments', () => {
    const hostile = 'keyword: ok '.repeat(40_000);
    const t0 = Date.now();
    const out = scrubSecrets(hostile);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(out).toBe(hostile);
  });

  // R2 P2-1 (review 6221665330): unknown lowercase concatenated *key names
  // must stay redacted — the gate is fail-closed, not an allowlist of compounds.
  it('fails closed on unknown concatenated *key credential identifiers', () => {
    for (const name of ['mykey', 'dbkey', 'sshkey', 'hmackey', 'sharedkey', 'serverkey', 'passkey', 'rediskey', 'publickey']) {
      expect(scrubSecrets(`${name}=DO_NOT_USE_REAL_VALUE`)).toBe(`${name}=<redacted>`);
      expect(scrubSecrets(`cmd --${name} DO_NOT_USE_REAL_VALUE`)).toBe(`cmd --${name} <redacted>`);
    }
  });

  // The trailing-*key default-deny must not reintroduce the original false
  // positives for ordinary English/UI words that happen to end in -key.
  it('keeps ordinary words ending in -key unredacted', () => {
    const clean = [
      'monkey=banana',
      'monkeys in the tree',
      'turkey for dinner',
      'hockey practice',
      'donkey cart',
      'jockey rider',
      'whiskey glass',
      'hotkey=Ctrl+C',
      'Mickey Mouse',
    ].join('\n');
    expect(scrubSecrets(clean)).toBe(clean);
  });

  // R2 P2-2: whitespace-free non-secret chains made the greedy-value + rewind
  // scan quadratic (~3s at 256KiB). The split candidate scan must stay linear.
  it('stays linear on whitespace-free non-secret key chains', () => {
    const chains = ['keyword:'.repeat(32_768), 'keyboard='.repeat(29_127)]; // ~256KiB each
    for (const hostile of chains) {
      const t0 = Date.now();
      const out = scrubSecrets(hostile);
      const ms = Date.now() - t0;
      expect(ms).toBeLessThan(1000);
      expect(out).toBe(hostile);
    }
  });
});
