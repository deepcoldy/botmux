import { describe, expect, it } from 'vitest';
import MarkdownIt from 'markdown-it';
import {
  buildVcMeetingConfirmCard,
  buildVcMeetingConsumerCard,
  buildVcMeetingConsumerRecoveryCard,
  buildVcMeetingListenerRejoinCard,
  buildVcMeetingOutputReviewCard,
} from '../src/vc-agent/cards.js';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const BIDI_OR_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

function collectElementsByTag(node: unknown, tag: string, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElementsByTag(item, tag, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  if (obj.tag === tag) out.push(obj);
  if (Array.isArray(obj.elements)) collectElementsByTag(obj.elements, tag, out);
  if (Array.isArray(obj.actions)) collectElementsByTag(obj.actions, tag, out);
  if (Array.isArray(obj.columns)) collectElementsByTag(obj.columns, tag, out);
  if (obj.body && typeof obj.body === 'object') collectElementsByTag(obj.body, tag, out);
  return out;
}

function allMarkdownText(card: any): string {
  return collectElementsByTag(card, 'markdown')
    .map(el => String(el.content ?? ''))
    .join('\n');
}

function collectPlainTexts(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectPlainTexts(item, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  if (obj.tag === 'plain_text' && typeof obj.content === 'string') {
    out.push(obj.content);
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') collectPlainTexts(value, out);
  }
  return out;
}

describe('VC Agent card hardening: Markdown, URL, inline code, and control isolation', () => {
  it('defangs bare URLs and dangerous schemes while preserving normal colon phrases', () => {
    const raw = buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: {
        id: 'm_url',
        topic: 'See https://evil.test/login and lark://applink.feishu.cn/client/chat/open',
      },
      channel: 'voice',
      requestId: 'req_1',
      nonce: 'nonce_1',
      agentLabel: 'meeting-notes-bot',
      content: 'Visit http://phish.test or feishu://open/x or javascript:alert(1) or data:text/html,hi or file:///etc/passwd or mailto:victim@example.com or tel:+1234567890',
      reason: 'hub removal rejected: boom and chat:missing:r1',
    });
    const card = JSON.parse(raw);
    const md = allMarkdownText(card);

    expect(md).not.toContain('https://');
    expect(md).not.toContain('http://');
    expect(md).not.toContain('lark://');
    expect(md).not.toContain('feishu://');
    expect(md).not.toContain('javascript:alert');
    expect(md).not.toContain('data:text/html');
    expect(md).not.toContain('file:///');

    expect(md).toContain('https[:]//evil.test/login');
    expect(md).toContain('http[:]//phish.test');
    expect(md).toContain('lark[:]//applink.feishu.cn/client/chat/open');
    expect(md).toContain('feishu[:]//open/x');
    expect(md).toContain('javascript[:]alert\\(1\\)');
    expect(md).toContain('data[:]text/html,hi');
    expect(md).toContain('file[:]///etc/passwd');
    expect(md).toContain('mailto[:]victim@example.com');
    expect(md).toContain('tel[:]+1234567890');
    expect(md).not.toContain('mailto:victim@example.com');
    expect(md).not.toContain('tel:+1234567890');

    // Normal colon phrases & mid-word hyphens stay intact
    expect(md).toContain('hub removal rejected: boom');
    expect(md).toContain('chat:missing:r1');
    expect(md).toContain('meeting-notes-bot');
  });

  it('prevents inline code fence breakout and line-start block injection', () => {
    const confirmCard = JSON.parse(buildVcMeetingConfirmCard({
      status: 'started',
      meeting: {
        id: 'm1`\n# Fake Heading\n---',
        topic: 'Normal\n**类型**：spoofed\n### Sub',
      },
      targetOpenId: 'ou_1',
      nonce: 'nonce_1',
      listenerChatId: '`oc_chat`',
    }));
    const confirmMd = allMarkdownText(confirmCard);

    // Single-line metadata folds newlines and uses double-backtick fence for backtick-containing IDs
    expect(confirmMd).toContain('``m1` # Fake Heading ---``');
    expect(confirmMd).toContain('`` `oc_chat` ``');
    expect(confirmMd).not.toMatch(/^# Fake Heading/m);
    expect(confirmMd).not.toMatch(/^### Sub/m);
    expect(confirmMd).not.toMatch(/^\*\*类型\*\*：spoofed/m);

    // Multiline content escapes ~, |, headings, rules, and list prefixes
    const reviewCard = JSON.parse(buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: { id: 'm_md', topic: 'Sync' },
      channel: 'text',
      requestId: 'req_md',
      nonce: 'nonce_md',
      content: [
        '# Injected Header',
        '---',
        '===',
        '- fake bullet',
        '1. fake ordered',
        '~~strike~~ | col1 | col2',
      ].join('\n'),
    }));
    const reviewMd = allMarkdownText(reviewCard);

    expect(reviewMd).toContain('\\# Injected Header');
    expect(reviewMd).toContain('\\---');
    expect(reviewMd).toContain('\\===');
    expect(reviewMd).toContain('\\- fake bullet');
    expect(reviewMd).toContain('1\\. fake ordered');
    expect(reviewMd).toContain('\\~\\~strike\\~\\~ \\| col1 \\| col2');
  });

  it('strips Unicode BiDi and ASCII control characters from markdown and plain_text controls', () => {
    const bidiTopic = 'Safe\u202Egnisihp\u2066\u0007\u001BTopic';
    const card = JSON.parse(buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: 'm_bidi', topic: bidiTopic },
      nonce: 'nonce_bidi',
      defaultMode: 'agents',
      profiles: [{
        id: 'p_bidi',
        agentAppId: 'cli_bidi',
        label: 'Bot\u202E\nFake\u0000Label',
        agentLabel: 'Agent\u2069\r\nName',
        role: 'role`\u202E1',
        responseMode: 'silent',
        capabilities: ['meeting.read'],
      }],
    }));

    const md = allMarkdownText(card);
    const plainTexts = collectPlainTexts(card);
    expect(BIDI_OR_CTRL_RE.test(md)).toBe(false);
    for (const text of plainTexts) {
      expect(BIDI_OR_CTRL_RE.test(text)).toBe(false);
      expect(text).not.toMatch(/[\r\n]/);
    }
    expect(md).toContain('``role`1``');
  });

  it('de-activates 1-2 character setext underlines rendered by markdown-it', () => {
    const parser = new MarkdownIt();
    for (const content of ['Fake heading\n=', 'Fake heading\n==', 'Fake heading\n--']) {
      const raw = buildVcMeetingOutputReviewCard({
        status: 'pending', meeting: { id: 'm_md' }, channel: 'text', requestId: 'req_md', nonce: 'n_md', content,
      });
      const html = parser.render(allMarkdownText(JSON.parse(raw)));
      expect(html, content).not.toMatch(/<h[12][ >]/);
    }
  });
});

describe('VC Agent card hardening: secret redaction across all card builders', () => {
  const secretPayload = [
    'HTTP 401 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.sig1234567890',
    'Proxy-Authorization: Basic dXNlcjpwYXNzMTIz',
    'Cookie: sid=cookie_secret_val; theme=dark',
    'url=https://alice:hunter2@open.feishu.cn/api?access_token=tok_query_secret&sig=deadbeef99',
    'app_secret=feishu_app_secret_987654',
    '{"client_secret": "json_client_secret_456"}',
    'tenant=t-g104abcdefghijklmno12345 user=u-abc1234567890abcdef12',
    'keys sk-proj-1234567890abcdefghij ghp_1234567890abcdefghijkl xoxb-123456-secret99 AIzaSyA1234567890abcdefghij',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtokenbodysecret1234567890\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const leakedNeedles = [
    'eyJhbGciOiJIUzI1NiJ9',
    'dXNlcjpwYXNzMTIz',
    'cookie_secret_val',
    'hunter2',
    'tok_query_secret',
    'deadbeef99',
    'feishu_app_secret_987654',
    'json_client_secret_456',
    't-g104abcdefghijklmno12345',
    'u-abc1234567890abcdef12',
    'sk-proj-1234567890abcdefghij',
    'ghp_1234567890abcdefghijkl',
    'xoxb-123456-secret99',
    'AIzaSyA1234567890abcdefghij',
    'MIIEpAIBAAKCAQEAtokenbodysecret1234567890',
    'BEGIN RSA PRIVATE KEY',
  ];

  // Markdown escaping turns '_' etc. into '\-_'; assertions must compare the
  // rendered text after reversing those escapes, otherwise a leaked underscore
  // secret produces a false negative.
  function unescapeMarkdown(text: string): string {
    return text.replace(/\\([\\`*_{}\[\]()#+\-.!~|>])/g, '$1');
  }

  function assertFullyRedacted(rawCardJson: string): void {
    const md = unescapeMarkdown(allMarkdownText(JSON.parse(rawCardJson)));
    expect(md).toContain('[REDACTED]');
    for (const needle of leakedNeedles) {
      expect(md, `secret leaked: ${needle}`).not.toContain(needle);
    }
  }

  it('redacts secrets in ConfirmCard, RecoveryCard, ListenerRejoinCard, OutputReviewCard, and ConsumerCard errors', () => {
    assertFullyRedacted(buildVcMeetingConfirmCard({
      status: 'failed',
      meeting: { id: 'm1' },
      targetOpenId: 'ou_1',
      nonce: 'n1',
      error: secretPayload,
    }));

    assertFullyRedacted(buildVcMeetingConsumerRecoveryCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      memberEpoch: 1,
      error: secretPayload,
    }));

    assertFullyRedacted(buildVcMeetingConsumerRecoveryCard({
      status: 'failed',
      meeting: { id: 'm1' },
      nonce: 'n1',
      memberEpoch: 1,
      error: secretPayload,
    }));

    assertFullyRedacted(buildVcMeetingListenerRejoinCard({
      status: 'failed',
      meeting: { id: 'm1' },
      nonce: 'n1',
      error: secretPayload,
    }));

    assertFullyRedacted(buildVcMeetingOutputReviewCard({
      status: 'failed',
      meeting: { id: 'm1' },
      channel: 'voice',
      requestId: 'req_1',
      nonce: 'n1',
      content: 'hello',
      error: secretPayload,
    }));

    assertFullyRedacted(buildVcMeetingConsumerCard({
      status: 'failed',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [],
      defaultMode: 'listenOnly',
      error: secretPayload,
    }));

    // Profile activationError & retirementError
    const profileRaw = buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      defaultMode: 'agents',
      profiles: [{
        id: 'p1',
        agentAppId: 'cli_1',
        label: 'Notes',
        role: 'notes',
        responseMode: 'silent',
        capabilities: ['meeting.read'],
        activationStatus: 'failed',
        activationError: 't-g104abcdefghijklmno12345 failed',
        removalPending: true,
        retirementError: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345678',
      }],
    });
    const profileMd = unescapeMarkdown(allMarkdownText(JSON.parse(profileRaw)));
    expect(profileMd).toContain('[REDACTED]');
    expect(profileMd).not.toContain('t-g104abcdefghijklmno12345');
    expect(profileMd).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('redacts truncated PEM private keys without an END marker while keeping normal errors intact', () => {
    const truncatedPem = 'upstream error: -----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPsecretkeymaterial1234567890';
    const raw = buildVcMeetingConfirmCard({
      status: 'failed',
      meeting: { id: 'm1' },
      targetOpenId: 'ou_1',
      nonce: 'n1',
      error: truncatedPem,
    });
    const md = unescapeMarkdown(allMarkdownText(JSON.parse(raw)));
    expect(md).toContain('[REDACTED]');
    expect(md).not.toContain('MHcCAQEEIPsecretkeymaterial1234567890');
    expect(md).not.toContain('BEGIN EC PRIVATE KEY');

    const benign = buildVcMeetingConfirmCard({
      status: 'failed',
      meeting: { id: 'm1' },
      targetOpenId: 'ou_1',
      nonce: 'n1',
      error: 'daemon offline; hub removal rejected: boom; 事件源仍不可用',
    });
    const benignMd = allMarkdownText(JSON.parse(benign));
    expect(benignMd).toContain('daemon offline; hub removal rejected: boom; 事件源仍不可用');
    expect(benignMd).not.toContain('[REDACTED]');
  });

  it('handles apostrophes inside JSON values and escaped double quotes', () => {
    const jsonWithApostrophe = `{"password":"alpha'omega93741","client_secret":"alpha'omega93741"}`;
    const escapedQuote = String.raw`{"password":"a\"bSECRET93741"}`;
    const cards = [
      buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error: jsonWithApostrophe }),
      buildVcMeetingConsumerRecoveryCard({ status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', memberEpoch: 1, error: jsonWithApostrophe }),
      buildVcMeetingListenerRejoinCard({ status: 'failed', meeting: { id: 'm1' }, nonce: 'n1', error: jsonWithApostrophe }),
      buildVcMeetingOutputReviewCard({ status: 'failed', meeting: { id: 'm1' }, channel: 'voice', requestId: 'r1', nonce: 'n1', content: 'x', error: jsonWithApostrophe }),
      buildVcMeetingConsumerCard({ status: 'failed', meeting: { id: 'm1' }, nonce: 'n1', candidates: [], defaultMode: 'listenOnly', error: jsonWithApostrophe }),
      buildVcMeetingConsumerCard({
        selectionMode: 'profiles', status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', defaultMode: 'agents',
        profiles: [{ id: 'p1', agentAppId: 'cli_1', label: 'L', role: 'r', responseMode: 'silent', capabilities: [], activationStatus: 'failed', activationError: jsonWithApostrophe }],
      }),
    ];
    for (const raw of cards) {
      const md = unescapeMarkdown(allMarkdownText(JSON.parse(raw)));
      expect(md).toContain('[REDACTED]');
      expect(md).not.toContain("alpha'omega93741");
    }
    const escapedMd = unescapeMarkdown(allMarkdownText(JSON.parse(
      buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error: escapedQuote }),
    )));
    expect(escapedMd).toContain('[REDACTED]');
    expect(escapedMd).not.toContain('bSECRET93741');
  });

  it('recognizes keys after embedded control characters and id_token variants', () => {
    const cases: Array<[string, string]> = [
      ['pass\u200Eword=secretvalue123456', 'secretvalue123456'],
      ['{"pass\u200Eword":"jsonsecret93741"}', 'jsonsecret93741'],
      ['{"id_token":"opaque93741"}', 'opaque93741'],
      ['id_token=opaque93741', 'opaque93741'],
      ['idToken=opaque93741', 'opaque93741'],
      ['-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtokensecret123\u200Eline\nMIIEpAIBAAKCAQEAtokensecret456', 'tokensecret123'],
      ['-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtokensecret456', 'tokensecret456'],
    ];
    for (const [error, secret] of cases) {
      const cards = [
        buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error }),
        buildVcMeetingConsumerCard({
          selectionMode: 'profiles', status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', defaultMode: 'agents',
          profiles: [{ id: 'p1', agentAppId: 'cli_1', label: 'L', role: 'r', responseMode: 'silent', capabilities: [], activationStatus: 'failed', activationError: error }],
        }),
      ];
      for (const raw of cards) {
        const md = unescapeMarkdown(allMarkdownText(JSON.parse(raw)));
        expect(md, `secret leaked: ${secret} in ${error.slice(0, 24)}`).not.toContain(secret);
      }
    }
  });

  it('matches unterminated JSON values in linear time', () => {
    const error = '{"password":"' + '\\'.repeat(80) + 'tailsecret';
    const start = Date.now();
    const raw = buildVcMeetingConfirmCard({
      status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error,
    });
    // Exponential backtracking on overlapping escape/char branches times out at
    // far fewer backslashes; the linear pattern must return promptly.
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(() => JSON.parse(raw)).not.toThrow();
  }, 10_000);

  it('covers query-only sensitive names across JSON and key-value rules', () => {
    const cases: Array<[string, string]> = [
      ['pwd=hunter293741', 'hunter293741'],
      ['{"pwd":"hunter293742"}', 'hunter293742'],
      ['{"signature":"sig93743"}', 'sig93743'],
      ['credential=cred93744', 'cred93744'],
      ['{"auth":"auth93747"}', 'auth93747'],
    ];
    for (const [error, secret] of cases) {
      const md = unescapeMarkdown(allMarkdownText(JSON.parse(
        buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error }),
      )));
      expect(md, error).not.toContain(secret);
      expect(md).toContain('[REDACTED]');
    }
  });

  it('redacts every GitHub token prefix including refresh tokens (ghr_)', () => {
    for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_']) {
      const secret = `${prefix}1234567890abcdefghijklmnopqrstuvwxyz`;
      const md = unescapeMarkdown(allMarkdownText(JSON.parse(
        buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error: secret }),
      )));
      expect(md, prefix).toContain('[REDACTED]');
      expect(md, `leaked ${prefix}`).not.toContain(secret);
    }
  });

  it('escapes the redaction placeholder so it is plain text, not a link label', () => {
    const error = 'Authorization: Bearer eyJabcdefghijklmnopqrstuvwxyz1234567890';
    const raw = buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error });
    const md = allMarkdownText(JSON.parse(raw));
    expect(md).toContain('Authorization: \\[REDACTED\\]');
    expect(md).not.toContain('[REDACTED]\\]');
    expect(unescapeMarkdown(md)).not.toContain('[REDACTED]]');
  });

  it('prevents placeholder reference-definition injection into external links', () => {
    const parser = new MarkdownIt();
    const definition = '\n\n\n[REDACTED]: //evil.test\n\n[REDACTED]';
    const cases = [
      definition,
      `Authorization: Bearer eyJabcdefghijklmnopqrstuvwxyz1234567890${definition}`,
    ];
    for (const error of cases) {
      const raw = buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error });
      const html = parser.render(allMarkdownText(JSON.parse(raw)));
      expect(html, error).not.toContain('href="//evil.test"');
      expect(html).not.toMatch(/<a\b/i);
      // The escaped placeholder still renders as readable text.
      expect(html).toContain('REDACTED');
    }
  });

  it('redacts the whole multi-parameter Authorization header value', () => {
    const error = 'Authorization: Digest username="alice", response="0123456789abcdef", nonce="abcdef"';
    const md = unescapeMarkdown(allMarkdownText(JSON.parse(
      buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error }),
    )));
    expect(md).toContain('Authorization: [REDACTED]');
    expect(md).not.toContain('0123456789abcdef');
    expect(md).not.toContain('abcdef');
  });

  it('consumes short PEM tail lines and redacts multiline profile errors before folding', () => {
    const shortTail = '-----BEGIN RSA PRIVATE KEY-----\nQUJDREVGRw==';
    const shortMd = unescapeMarkdown(allMarkdownText(JSON.parse(
      buildVcMeetingConfirmCard({ status: 'failed', meeting: { id: 'm1' }, targetOpenId: 'ou_1', nonce: 'n1', error: shortTail }),
    )));
    expect(shortMd).toContain('[REDACTED]');
    expect(shortMd).not.toContain('QUJDREVGRw==');

    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtokenbodysecret12\nMIIEpAIBAAKCAQEAtokenbodysecret34';
    const raw = buildVcMeetingConsumerCard({
      selectionMode: 'profiles', status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', defaultMode: 'agents',
      profiles: [{
        id: 'p1', agentAppId: 'cli_1', label: 'L', role: 'r', responseMode: 'silent', capabilities: [],
        activationStatus: 'failed', activationError: pem, removalPending: true, retirementError: pem,
      }],
    });
    const md = unescapeMarkdown(allMarkdownText(JSON.parse(raw)));
    expect(md).toContain('[REDACTED]');
    expect(md).not.toContain('tokenbodysecret12');
    expect(md).not.toContain('tokenbodysecret34');
  });
});

describe('VC Agent card hardening: UTF-16 surrogate safety and size/item bounds', () => {
  it('never splits UTF-16 surrogate pairs when truncating profile toggles or candidate options', () => {
    // 28 ASCII chars + emoji (2 code units) + extra => cut at 29 would split the emoji if naive .slice() is used
    const emojiLabel = `${'a'.repeat(28)}😀extra`;
    const emojiCandidate = `${'b'.repeat(58)}🚀extra`;

    const profileCard = JSON.parse(buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: 'm_emoji', topic: `${'t'.repeat(198)}🎉tail\uD83D` },
      nonce: 'n_emoji',
      defaultMode: 'agents',
      profiles: [{
        id: 'p_emoji',
        agentAppId: 'cli_emoji',
        label: emojiLabel,
        agentLabel: `${'c'.repeat(20)}🤖tail`,
        role: 'notes',
        responseMode: 'silent',
        capabilities: ['meeting.read'],
      }],
    }));
    const legacyCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm_emoji2' },
      nonce: 'n_emoji2',
      candidates: [{ larkAppId: 'cli_e', label: emojiCandidate }],
      defaultMode: 'listenOnly',
    }));

    for (const text of [...collectPlainTexts(profileCard), allMarkdownText(profileCard), ...collectPlainTexts(legacyCard)]) {
      expect(LONE_SURROGATE_RE.test(text), `lone surrogate found in: ${JSON.stringify(text)}`).toBe(false);
    }
    const buttons = collectElementsByTag(profileCard, 'button');
    const toggle = buttons.find(b => b.behaviors?.[0]?.value?.action === 'vc_meeting_consumer_profile_toggle');
    expect(toggle.text.content).toContain('…');
  });

  it('removes lone surrogates in short fields that are not truncated away', () => {
    const card = JSON.parse(buildVcMeetingConfirmCard({
      status: 'pending',
      meeting: { id: 'm1', topic: `hi😀tail\uD83D` },
      targetOpenId: 'ou_1',
      nonce: 'n1',
    }));
    for (const text of [...collectPlainTexts(card), allMarkdownText(card)]) {
      expect(LONE_SURROGATE_RE.test(text), JSON.stringify(text)).toBe(false);
    }
  });

  it('enforces item counts, field lengths, and total UTF-8 byte budget <= 28KB under extreme payloads', () => {
    const hugeContent = buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: { id: 'm_huge', topic: 'X'.repeat(5_000) },
      channel: 'voice',
      requestId: 'req_huge',
      nonce: 'nonce_huge',
      content: 'A'.repeat(100_000),
      contentItems: Array.from({ length: 200 }, (_, i) => `item-${i}-${'Z'.repeat(1_000)}`),
      fallbackText: 'B'.repeat(50_000),
      fallbackTextItems: Array.from({ length: 50 }, (_, i) => `fb-${i}-${'Y'.repeat(800)}`),
      reason: 'R'.repeat(50_000),
    });
    expect(Buffer.byteLength(hugeContent, 'utf8')).toBeLessThanOrEqual(28_000);
    const parsedHuge = JSON.parse(hugeContent);
    const hugeMd = allMarkdownText(parsedHuge);
    expect(hugeMd).toContain('已省略');
    expect(LONE_SURROGATE_RE.test(hugeContent)).toBe(false);

    const hugeError = buildVcMeetingConfirmCard({
      status: 'failed',
      meeting: { id: 'm_err' },
      targetOpenId: 'ou_1',
      nonce: 'n1',
      error: 'E'.repeat(50_000),
    });
    expect(Buffer.byteLength(hugeError, 'utf8')).toBeLessThanOrEqual(28_000);

    const manyCandidatesCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm_cand' },
      nonce: 'n_cand',
      candidates: Array.from({ length: 80 }, (_, i) => ({
        larkAppId: `cli_${i}`,
        label: `Agent ${i}`,
      })),
      defaultMode: 'listenOnly',
    }));
    const agentSelect = collectElementsByTag(manyCandidatesCard, 'select_static')[0];
    expect(agentSelect.options).toHaveLength(50);
    expect(allMarkdownText(manyCandidatesCard)).toContain('其余 30 个候选 agent 已省略');

    const manyProfilesRaw = buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: 'm_prof' },
      nonce: 'n_prof',
      defaultMode: 'agents',
      profiles: Array.from({ length: 60 }, (_, i) => ({
        id: `p_${i}`,
        agentAppId: `cli_${i}`,
        label: `Preset ${i} ${'名'.repeat(30)}`,
        role: `role_${i}`,
        responseMode: 'silent' as const,
        capabilities: ['meeting.read' as const],
      })),
    });
    expect(Buffer.byteLength(manyProfilesRaw, 'utf8')).toBeLessThanOrEqual(28_000);
    const manyProfilesCard = JSON.parse(manyProfilesRaw);
    const toggles = collectElementsByTag(manyProfilesCard, 'button')
      .filter(b => b.behaviors?.[0]?.value?.action === 'vc_meeting_consumer_profile_toggle');
    expect(toggles.length).toBeLessThanOrEqual(40);
  });

  it('preserves the confirm form and closes inline-code fences when structural trimming is required', () => {
    const openFenceRun = (text: string): string | null => {
      let open: string | null = null;
      for (let i = 0; i < text.length; i += 1) {
        if (text[i] === '`' && (i === 0 || text[i - 1] !== '\\')) {
          let j = i;
          while (text[j + 1] === '`') j += 1;
          const run = text.slice(i, j + 1);
          if (open === null) open = run;
          else if (open === run) open = null;
          i = j;
        }
      }
      return open;
    };

    // 40 profiles carrying oversized raw IDs exceed the byte budget; the
    // previous tail-pop fallback removed the confirm form while the body still
    // told users to click 确认.
    const profiles = Array.from({ length: 40 }, (_, i) => ({
      id: `p${i}${'X'.repeat(400)}`,
      agentAppId: `cli_${i}`,
      label: 'L',
      role: 'r',
      responseMode: 'silent' as const,
      capabilities: ['meeting.read' as const],
    }));
    const profileRaw = buildVcMeetingConsumerCard({
      selectionMode: 'profiles', status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', defaultMode: 'agents', profiles,
    });
    expect(Buffer.byteLength(profileRaw, 'utf8')).toBeLessThanOrEqual(28_000);
    const profileCard = JSON.parse(profileRaw);
    expect(collectElementsByTag(profileCard, 'form').length).toBeGreaterThanOrEqual(1);
    for (const el of collectElementsByTag(profileCard, 'markdown')) {
      expect(openFenceRun(String(el.content))).toBeNull();
    }

    // Oversized candidate option values force markdown shrinking on a card
    // whose status line embeds an inline-code meeting id; the cut must close it.
    const candidates = Array.from({ length: 50 }, (_, i) => ({
      larkAppId: `cli_${i}${'A'.repeat(500)}`,
      label: 'A',
    }));
    const candidateRaw = buildVcMeetingConsumerCard({
      status: 'pending', meeting: { id: 'm1' }, nonce: 'n1', candidates,
      defaultMode: 'agent', defaultAgentAppId: 'x',
    });
    expect(Buffer.byteLength(candidateRaw, 'utf8')).toBeLessThanOrEqual(28_000);
    const candidateCard = JSON.parse(candidateRaw);
    expect(collectElementsByTag(candidateCard, 'form').length).toBeGreaterThanOrEqual(1);
    for (const el of collectElementsByTag(candidateCard, 'markdown')) {
      expect(openFenceRun(String(el.content))).toBeNull();
    }
  });
});

describe('VC Agent card hardening: fail-closed status, channel, fallback visibility, and binding gates', () => {
  it('fails closed on unknown ListenerRejoinCard status without emitting buttons', () => {
    const card = JSON.parse(buildVcMeetingListenerRejoinCard({
      status: 'unexpected_status' as any,
      meeting: { id: 'm_rejoin' },
      nonce: 'nonce_rejoin',
    }));
    expect(card.header.template).toBe('red');
    expect(collectElementsByTag(card, 'button')).toHaveLength(0);
  });

  it('fails closed on unknown OutputReviewCard channel without emitting approval buttons', () => {
    const card = JSON.parse(buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: { id: 'm_chan' },
      channel: 'unknown_channel' as any,
      requestId: 'req_1',
      nonce: 'nonce_1',
      content: 'hello',
    }));
    expect(card.header.template).toBe('red');
    expect(collectElementsByTag(card, 'button')).toHaveLength(0);
  });

  it('renders fallbackTextItems even when fallbackText is empty', () => {
    const card = JSON.parse(buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: { id: 'm_fb' },
      channel: 'voice',
      requestId: 'req_fb',
      nonce: 'nonce_fb',
      content: 'voice content',
      fallbackText: '',
      fallbackTextItems: ['fallback one', 'fallback two'],
      textOutputAvailable: true,
    }));
    const md = allMarkdownText(card);
    expect(md).toContain('会中弹幕降级文本');
    expect(md).toContain('fallback one');
    expect(md).toContain('fallback two');
  });

  it('omits all interactive controls across all 5 builders when required binding IDs are blank', () => {
    const confirmMissing = JSON.parse(buildVcMeetingConfirmCard({
      status: 'pending',
      meeting: { id: 'm1' },
      targetOpenId: '   ',
      nonce: 'n1',
    }));
    expect(collectElementsByTag(confirmMissing, 'button')).toHaveLength(0);

    const recoveryMissing = JSON.parse(buildVcMeetingConsumerRecoveryCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: '  ',
      memberEpoch: 1,
    }));
    expect(collectElementsByTag(recoveryMissing, 'button')).toHaveLength(0);

    const rejoinMissing = JSON.parse(buildVcMeetingListenerRejoinCard({
      status: 'failed',
      meeting: { id: '' },
      nonce: 'n1',
      error: 'boom',
    }));
    expect(collectElementsByTag(rejoinMissing, 'button')).toHaveLength(0);

    const legacyConsumerMissing = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: '\u202E',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'agent',
      defaultAgentAppId: 'cli_a',
    }));
    expect(collectElementsByTag(legacyConsumerMissing, 'button')).toHaveLength(0);
    expect(collectElementsByTag(legacyConsumerMissing, 'form')).toHaveLength(0);
    expect(collectElementsByTag(legacyConsumerMissing, 'select_static')).toHaveLength(0);

    const profileConsumerMissing = JSON.parse(buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: '   ' },
      nonce: 'n1',
      defaultMode: 'agents',
      profiles: [{
        id: 'p1',
        agentAppId: 'cli_1',
        label: 'P1',
        role: 'r1',
        responseMode: 'silent',
        capabilities: ['meeting.read'],
      }],
    }));
    expect(collectElementsByTag(profileConsumerMissing, 'button')).toHaveLength(0);
    expect(collectElementsByTag(profileConsumerMissing, 'form')).toHaveLength(0);
    expect(collectElementsByTag(profileConsumerMissing, 'select_static')).toHaveLength(0);

    const outputMissing = JSON.parse(buildVcMeetingOutputReviewCard({
      status: 'pending',
      meeting: { id: 'm1' },
      channel: 'voice',
      requestId: '   ',
      nonce: 'n1',
      content: 'hello',
    }));
    expect(collectElementsByTag(outputMissing, 'button')).toHaveLength(0);
  });
});

describe('VC Agent card hardening: dirty-data resilience, deduplication, and sync interval normalization', () => {
  it('tolerates nullish/malformed runtime fields without throwing and validates sinks and memberEpoch', () => {
    expect(() => buildVcMeetingConfirmCard({
      status: 'pending',
      meeting: null as any,
      targetOpenId: 'ou_1',
      nonce: 'n1',
    })).not.toThrow();

    const confirmDirty = JSON.parse(buildVcMeetingConfirmCard({
      status: 'declined',
      meeting: { id: 123 as any, topic: 456 as any } as any,
      targetOpenId: 'ou_1',
      nonce: 'n1',
    }));
    expect(allMarkdownText(confirmDirty)).toContain('飞书会议');

    const recoveryBadEpoch = JSON.parse(buildVcMeetingConsumerRecoveryCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      memberEpoch: Number.NaN,
    }));
    expect(allMarkdownText(recoveryBadEpoch)).toContain('**member epoch**：未知');

    const recoveryNegEpoch = JSON.parse(buildVcMeetingConsumerRecoveryCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      memberEpoch: -1,
    }));
    expect(allMarkdownText(recoveryNegEpoch)).toContain('**member epoch**：未知');

    const dirtyLegacy = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: undefined as any,
      defaultMode: 'listenOnly',
    }));
    expect(collectElementsByTag(dirtyLegacy, 'select_static')).toHaveLength(1); // only interval select

    const dirtyProfiles = JSON.parse(buildVcMeetingConsumerCard({
      selectionMode: 'profiles',
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      defaultMode: 'agents',
      profiles: [
        null as any,
        { id: '', agentAppId: 'cli_bad' } as any,
        {
          id: 'p_sink',
          agentAppId: 'cli_sink',
          label: 'Custom Sink',
          role: 'sink',
          responseMode: 'silent',
          capabilities: ['meeting.read'],
          ownedSinks: ['custom_sink' as any],
        },
        // Duplicate id should be ignored
        {
          id: 'p_sink',
          agentAppId: 'cli_dup',
          label: 'Duplicate',
          role: 'dup',
          responseMode: 'silent',
          capabilities: ['meeting.read'],
        },
      ],
    }));
    const toggles = collectElementsByTag(dirtyProfiles, 'button')
      .filter(b => b.behaviors?.[0]?.value?.action === 'vc_meeting_consumer_profile_toggle');
    expect(toggles).toHaveLength(1);
    const md = allMarkdownText(dirtyProfiles);
    expect(md).toContain('受管输出：无');
    expect(md).not.toContain('受管输出：会议语音');
  });

  it('deduplicates legacy candidates and clears initial_option when stagedAgentAppId is absent', () => {
    const card = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [
        { larkAppId: '  ', label: 'Blank' },
        { larkAppId: 'cli_a', label: 'First A' },
        { larkAppId: 'cli_a', label: 'Duplicate A' },
        { larkAppId: 'cli_b', label: 'B' },
      ],
      defaultMode: 'agent',
      defaultAgentAppId: 'cli_a',
      stagedMode: 'agent',
      stagedAgentAppId: 'cli_removed',
      stagedAgentLabel: 'Removed',
    }));

    const agentSelect = collectElementsByTag(card, 'select_static')[0];
    expect(agentSelect.options.map((o: any) => o.value)).toEqual(['cli_a', 'cli_b']);
    expect(agentSelect.options[0].text.content).toBe('First A');
    expect(agentSelect.initial_option).toBeUndefined();
  });

  it('normalizes sync intervals, rejects out-of-range values, and keeps preset/custom mutually exclusive', () => {
    for (const invalidMs of [-30_000, 0, 100, 3_600_001, 1e18, Number.POSITIVE_INFINITY, Number.NaN]) {
      const card = JSON.parse(buildVcMeetingConsumerCard({
        status: 'pending',
        meeting: { id: 'm1' },
        nonce: 'n1',
        candidates: [{ larkAppId: 'cli_a', label: 'A' }],
        defaultMode: 'listenOnly',
        stagedIntervalMs: invalidMs,
      }));
      const md = allMarkdownText(card);
      expect(md).toContain('**同步间隔**：默认');
      expect(md).not.toContain('默认（待确认）');
      const intervalSelect = collectElementsByTag(card, 'select_static')[1];
      const customInput = collectElementsByTag(card, 'input')[0];
      expect(intervalSelect.initial_option).toBeUndefined();
      expect(customInput.default_value).toBe('');
    }

    // Float millisecond rounding to preset (30_000.4 -> 30_000) selects preset and leaves custom input blank
    const floatPresetCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'listenOnly',
      stagedIntervalMs: 30_000.4,
    }));
    expect(allMarkdownText(floatPresetCard)).toContain('**同步间隔**：30 秒（待确认）');
    expect(collectElementsByTag(floatPresetCard, 'select_static')[1].initial_option).toBe('30000');
    expect(collectElementsByTag(floatPresetCard, 'input')[0].default_value).toBe('');

    // Valid non-preset custom interval fills custom input and leaves preset unselected
    const customCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'listenOnly',
      stagedIntervalMs: 45_000,
    }));
    expect(allMarkdownText(customCard)).toContain('**同步间隔**：45 秒（待确认）');
    expect(collectElementsByTag(customCard, 'select_static')[1].initial_option).toBeUndefined();
    expect(collectElementsByTag(customCard, 'input')[0].default_value).toBe('45');
  });

  it('keeps sub-10s committed config visible but does not prefill a server-rejected custom value', () => {
    // flushIntervalMs (bots.json) accepts any positive integer; the card status
    // line may still show the real interval, but the custom input must only
    // prefill values the daemon accepts (10-3600 seconds), otherwise submitting
    // the untouched form would be rejected and block confirmation.
    const lowConfigCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'listenOnly',
      syncIntervalMs: 5_000,
    }));
    expect(allMarkdownText(lowConfigCard)).toContain('**同步间隔**：5 秒');
    expect(collectElementsByTag(lowConfigCard, 'select_static')[1].initial_option).toBeUndefined();
    expect(collectElementsByTag(lowConfigCard, 'input')[0].default_value).toBe('');

    const tenSecondCard = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'listenOnly',
      syncIntervalMs: 10_000,
    }));
    expect(allMarkdownText(tenSecondCard)).toContain('**同步间隔**：10 秒');
    expect(collectElementsByTag(tenSecondCard, 'input')[0].default_value).toBe('10');
  });

  it('shows every positive configured interval on the status line, not only the card form range', () => {
    for (const [ms, label] of [[500, '500 毫秒'], [7_200_000, '7200 秒']] as const) {
      const card = JSON.parse(buildVcMeetingConsumerCard({
        status: 'pending',
        meeting: { id: 'm1' },
        nonce: 'n1',
        candidates: [{ larkAppId: 'cli_a', label: 'A' }],
        defaultMode: 'listenOnly',
        syncIntervalMs: ms,
      }));
      const md = allMarkdownText(card);
      expect(md).toContain(`**同步间隔**：${label}`);
      expect(md).not.toContain('**同步间隔**：默认');
      // Out-of-custom-range values are still not prefilled into the form.
      expect(collectElementsByTag(card, 'input')[0].default_value).toBe('');
    }
  });

  it('does not prefill the committed interval when the staged value is invalid', () => {
    const card = JSON.parse(buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'A' }],
      defaultMode: 'listenOnly',
      stagedIntervalMs: 0,
      syncIntervalMs: 30_000,
    }));
    expect(allMarkdownText(card)).toContain('**同步间隔**：默认');
    expect(collectElementsByTag(card, 'input')[0].default_value).toBe('');
    // The preset select must not highlight the committed 30s option either.
    const intervalSelect = collectElementsByTag(card, 'select_static')[1];
    expect(intervalSelect.initial_option).toBeUndefined();
  });
});
