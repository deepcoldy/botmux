import { describe, expect, it } from 'vitest';
import { redactMessageSecrets, redactSecrets } from '../src/core/guest-guard/secret-redaction.js';

// Assembled at run time: push protection rejects credential-shaped literals.
const fake = (...parts: string[]) => parts.join('');
const random = 'q7Zr2Kd9Xw4Tn8Bv5Lc3';
const jwt = [{ alg: 'HS256' }, { sub: 'visitor' }].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + `.${random}`;
const pem = (body: string, end = true) =>
  [fake('-----BEGIN RSA ', 'PRIVATE KEY-----'), body, ...(end ? [fake('-----END RSA ', 'PRIVATE KEY-----')] : [])].join('\n');

describe('credentials in outbound replies', () => {
  it.each([
    ['a prefixed API key', `key is ${fake('sk', '-', random, random)} ok`, random],
    ['an env assignment', `DB_PASSWORD=${random}`, random],
    ['an upper-case secret key', `SECRET_KEY=${random}`, random],
    ['a lower-case secret key', `secret_key=${random}`, random],
    ['a camel-case secret key', `secretKey=${random}`, random],
    ['a hyphenated secret key', `secret-key=${random}`, random],
    ['a JSON field', `{"client_secret": "${random}"}`, random],
    ['a YAML field', `api-key: ${random}`, random],
    ['a query parameter', `https://example.com/cb?access_token=${random}&x=1`, random],
    ['Chinese prose', `数据库密码：${random}`, random],
    ['an Authorization header', `curl -H "Authorization: Basic ${Buffer.from('user:letmein').toString('base64')}" https://example.com`, Buffer.from('user:letmein').toString('base64')],
    ['a bare bearer token', `use bearer ${random}`, random],
    ['a cookie header', `Cookie: sid=${random}; theme=dark`, random],
    ['a cookie assignment', `COOKIE=sid=${random}; theme=dark`, random],
    ['a URL-encoded key-value separator', `password%3D${random}`, random],
    ['a full-width equals sign', `password＝${random}`, random],
    ['a presentation-form colon', `password︰${random}`, random],
    ['a password in a URL', 'postgres://app:hunter@db.example.com/x', 'hunter'],
    ['a token-only URL userinfo', `https://${random}@example.com/repo`, random],
    ['a JWT', `got ${jwt}`, jwt.split('.')[1]!],
    ['a chat access token', `token t-${random}${random}`, random],
    ['a private key', `before\n${pem(random)}\nafter`, random],
    ['a private key cut off before its end', pem(random, false), random],
  ])('hides %s', (_name, text, secret) => {
    const clean = redactSecrets(text);
    expect(clean).not.toContain(secret);
    expect(clean).toContain('[REDACTED]');
    // Frames are redrawn from already-sent text.
    expect(redactSecrets(clean)).toBe(clean);
  });

  it.each([
    'const apiKey = process.env.SERVICE_API_KEY_2;',
    'token = getTokenV2FromStore(config)',
    'password: ${DB_PASSWORD_1}',
    'export API_KEY=$SERVICE_KEY_V2',
    'secret: OPENAI_API_KEY_2',
    'file_token: boxcn8Kd72hsKq91ns7',
    '"page_token": "a8f9d7c6b5a4e3d2"',
    'maxTokens: claude-model-20251101',
    'usage: 12345678 tokens, 42s',
    'Authorization: required for every route',
    'bearer authentication is described below',
    'commit 1fef1d8270aa55bb66cc77dd88ee99ff00112233',
    'https://example.com/docx/AbCd1234EfGh5678?from=wiki',
    'user@example.com 的邮箱，端口 http://localhost:8080/a@b',
    pem('x').replace(/PRIVATE KEY/g, 'CERTIFICATE'),
  ])('keeps ordinary text: %s', text => {
    expect(redactSecrets(text)).toBe(text);
  });

  it('cleans what a card shows and leaves its links and callbacks working', () => {
    const link = `https://example.com/s/1?token=${random}`;
    const card = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: `password=${random}` } },
      body: { elements: [
        { tag: 'markdown', content: `password=${random}` },
        { tag: 'button', text: { tag: 'plain_text', content: 'Open' }, multi_url: { url: link }, behaviors: [{ type: 'open_url', default_url: link }] },
        { tag: 'button', value: { action: 'x', token: `password=${random}` } },
      ] },
    };
    const clean = JSON.parse(redactMessageSecrets(JSON.stringify(card), 'interactive'));
    expect(clean.header.title.content).not.toContain(random);
    expect(clean.body.elements[0].content).not.toContain(random);
    expect(clean.body.elements.slice(1)).toEqual(card.body.elements.slice(1));
  });

  it('returns an untouched body byte for byte and covers every text-bearing type', () => {
    const spaced = '{ "schema": "2.0", "body": { "elements": [] } }';
    expect(redactMessageSecrets(spaced, 'interactive')).toBe(spaced);
    const post = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: `secret=${random}` }]] } });
    expect(redactMessageSecrets(post, 'post')).not.toContain(random);
    expect(redactMessageSecrets(`secret=${random}`, 'text')).not.toContain(random);
    expect(redactMessageSecrets(`{broken secret=${random}`, 'interactive')).not.toContain(random);
    const image = JSON.stringify({ image_key: `secret=${random}` });
    expect(redactMessageSecrets(image, 'image')).toBe(image);
  });

  it('stays linear on hostile input', () => {
    const size = 200_000;
    const inputs = ['a'.repeat(size), 'token'.repeat(size / 5), '-----BEGIN '.repeat(size / 11), 'a://b:'.repeat(size / 6), 'secret:'.repeat(size / 7), 'a-'.repeat(size / 2)];
    const started = performance.now();
    for (const input of inputs) redactSecrets(input);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
