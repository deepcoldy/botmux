import { describe, expect, it } from 'vitest';
import {
  localJumpTargets, prepareLocalAddressContent, sanitizeLocalAddressNode, sanitizeLocalAddressText,
} from '../src/im/lark/local-address-policy.js';
import { isHostCapabilityLink } from '../src/core/host-capability-link.js';
import { hasExcessiveLinkLabelWork, INLINE_LABEL_SCAN_WORK_BUDGET } from '../src/services/link-ref-extractor.js';
import { measureWork } from './helpers/bounded-work.js';

// The shared `timed` helper bounds CPU time rather than wall time: inside a
// 50-file Bun batch an oversubscribed runner stretched the guarded ~1 MB
// "masks 1MB of short local links" case to 1021 ms wall while its on-CPU cost
// stayed ~0.3-1.2 s. The ceiling keeps several-fold margin for slower CI
// cores and Bun GC-thread accounting; the budget-gate assertions in the large
// cases below are the deterministic guard-off mutation killers.
const TIMED_MAX_CPU_MS = 5_000;
// The dedicated linearity loop below guards the disjoint single-pass scan; its
// unguarded quadratic overlap path exceeds 3000 ms wall at 32k pairs while the
// guarded pass uses only a few ms of CPU.
const LINEAR_PAIR_MAX_CPU_MS = 500;

// Construct UNC paths with ordinary escapes rather than String.raw templates:
// the Bun test engine re-escapes a non-ASCII character that directly follows a
// backslash inside String.raw, replacing it with an ASCII unicode escape text,
// which feeds a mangled path to the policy and fails only on the bun leg.
const uncPath = (server: string, ...parts: string[]): string => '\\\\' + [server, ...parts].join('\\');

describe('local address presentation policy', () => {
  it.each([
    'drive:file:download drive:file:upload drive:file.like:readonly drive:file.meta.sec_label.read_only',
    'file:download file:relative/path',
    'vscode:extension/ms-python.python',
    '/login --scope --allow-unknown minutes:minutes.basic:read drive:file:download drive:file:upload offline_access',
    '```ts\n{ file: string; cursor: number; idea?: boolean; skill: string }\n```',
    '```css\n.button { cursor: pointer; }\n```',
    '```yaml\nfile: README.md\ncursor: 12\natom: 1\nskill: example\n```',
    'idea: next step · 文件 file: README.md',
    'foo:vscode:bar config.file:read my-cursor:status skill:deploy-runbook',
    'https://example.com/api/file:download',
  ])('keeps non-URI scheme-like text unchanged: %s', text => {
    expect(sanitizeLocalAddressText(text)).toBe(text);
  });

  it.each([
    String.raw`'(?:\\.|[^'\\])*'`,
    String.raw`const stripped = code.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g, ' ');`,
    String.raw`/[.*+?^$(){}|[\]\\]/g`,
    String.raw`'\\n' '\\r\\n' '\\s\\S' '\\foo\\bar' '\\\\'`,
    String.raw`/\\?\w+/ /\\.\d+/ /\\.\s*/`,
    String.raw`a + b \\ c + d`,
    '好的~',
  ])('keeps regex escapes, backslash literals and trailing tilde unchanged: %s', text => {
    expect(sanitizeLocalAddressText(text)).toBe(text);
  });

  it.each([
    String.raw`\\devbox\share\private.txt`,
    String.raw`\\10.20.30.40\c$\secret.txt`,
    String.raw`\\wsl$\Ubuntu\home\alice\a.txt`,
    String.raw`\\wsl.localhost\Ubuntu\home\alice\a.txt`,
    String.raw`\\?\C:\Users\alice\private.txt`,
    String.raw`\\?\UNC\devbox\share\private.txt`,
    String.raw`\\.\pipe\docker_engine`,
    uncPath('devbox', '共享', 'secret.txt'),
  ])('still masks Windows UNC and device paths: %s', path => {
    expect(sanitizeLocalAddressText('路径：' + path, { internalFileLabel: '[F]' })).toBe('路径：[F]');
  });

  it.each([
    uncPath('服务器', '共享', 'secret.txt'),
    uncPath('服务器', 'c'),
    uncPath('服务器', '我'),
    String.raw`\\a\b\c.txt`,
    String.raw`\\a\share\f.txt`,
    String.raw`\\S\c$`,
  ])('masks Unicode and one-character-server UNC paths: %s', path => {
    expect(sanitizeLocalAddressText('路径：' + path, { internalFileLabel: '[F]' })).toBe('路径：[F]');
  });

  it.each([
    String.raw`(?:\\a\b)`,
    String.raw`\\a\b`,
  ])('keeps ambiguous one-character-server escape shapes readable: %s', text => {
    expect(sanitizeLocalAddressText(text)).toBe(text);
  });

  it('still masks a two-character server with a one-character share', () => {
    // Structurally identical to a regex escape, but the ASCII branch keeps the
    // security-leaning masking choice for established >=2-char server names.
    expect(sanitizeLocalAddressText(String.raw`\\ab\c`, { internalFileLabel: '[F]' })).toBe('[F]');
  });

  it.each([
    'file:///Users/alice/project/a.ts', 'FILE://localhost/tmp/test.txt', 'file:/home/alice/a.ts',
    'file:C:/Users/alice/a.ts', 'file:C|/Users/alice/a.ts', 'file:\\Users\\alice\\a.ts',
    'file:../secret.txt', 'file:./secret.txt', 'file:..\\secret.txt', 'file:.\\secret.txt',
    'file:%2Fhome%2Falice%2Fsecret.txt', 'file:%2fhome%2falice%2fsecret.txt',
    'file:%5CUsers%5Calice%5Csecret.txt', 'file:%5cUsers%5calice%5csecret.txt',
    'vscode://file/home/alice/a.ts:10:2', 'vscode-insiders://file/Users/alice/a.ts',
    'vscode-remote://ssh-remote+host/home/alice/a.ts', 'vscode:/project/a.ts',
    'cursor://file/Users/alice/a.ts:1', 'idea://open?file=/Users/alice/a.ts',
    'jetbrains://idea/navigate/reference?project=example', 'subl://open?url=/Users/alice/a.ts', 'atom://open/a.ts',
    'skill://local/example', 'skill:/home/alice/.claude/skills/example',
  ])('replaces the whole local URI after prose punctuation: %s', uri => {
    expect(sanitizeLocalAddressText('路径:' + uri, { internalFileLabel: '[F]' })).toBe('路径:[F]');
  });

  it.each(['file:///tmp/a', 'vscode://file/tmp/a', 'file:download'])('blocks local link targets in Markdown and cards: %s', target => {
    expect(sanitizeLocalAddressText(`[open](${target})`, { unavailableLinkLabel: ' [blocked]' })).toBe('open [blocked]');
    expect(() => sanitizeLocalAddressNode({ pc_url: target }, { linkFieldsOnly: true }))
      .toThrowError(expect.objectContaining({ code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED' }));
  });

  it.each([
    '/home/alice/private.txt', '/Users/alice/private.txt', '/data00/home/alice/private.txt',
    '/tmp/result.txt', '/etc/botmux/private.json', '/usr/local/share/secret.txt', '/dev/shm/private.txt',
    '~/.agents/skills/a/SKILL.md', '$HOME/.config/a',
    '$' + '{HOME}/.config/a', '%USERPROFILE%\\private.txt', 'C:\\Users\\alice\\private.txt',
    'C:/Users/alice/private.txt', '\\\\devbox\\share\\private.txt',
    'file:///tmp/report.md', 'vscode://file/home/alice/main.ts',
    'http://localhost:3000/report', 'http://127.0.0.2/report', 'http://[::1]/report',
    'http://[::ffff:127.0.0.1]/report', 'http://2130706433/report',
    'http://alice@localhost:3000/report', '127.0.0.1:3000/report', 'localhost:3000/report',
    'http:/localhost:3000/report', 'http:\\localhost:3000/report', 'http:localhost:3000/report',
    'https:/127.0.0.1:3000/report', '0.0.0.0:3000/report', '[::1]:3000/report', '::1',
  ])('does not emit the concrete local address %s', address => {
    expect(sanitizeLocalAddressText('结果：' + address)).not.toContain(address);
  });

  it.each([
    '[技能](</home/alice/My Skills/SKILL.md>)',
    '[技能](%2Fhome%2Falice%2FSKILL.md)',
    '[技能](%252Fhome%252Falice%252FSKILL.md)',
    '[技能](home/alice/SKILL.md)',
    '[技能](./SKILL.md)',
    '[技能](</data00/home/alice/My Skills/SKILL.md',
  ])('preserves only the name of a skill link: %s', text => {
    expect(sanitizeLocalAddressText(text)).toBe('技能');
  });

  it('converts workspace paths and line numbers to relative references', () => {
    const context = { workspaceRoots: ['/srv/project', '/custom/project'] };
    expect(sanitizeLocalAddressText('[入口](/srv/project/src/index.ts:12)', context)).toBe('入口 (src/index.ts:12)');
    expect(sanitizeLocalAddressText('修改 /custom/project/src/index.ts:12', context)).toBe('修改 src/index.ts:12');
    expect(sanitizeLocalAddressText('修改 /srv/project/../../home/alice/secret', context)).not.toContain('/home/alice');
  });

  it('handles reference-style links and removes the local definition', () => {
    const text = '[技能][ref]\n\n[ref]: /home/alice/SKILL.md "说明"\n\n[活动][remote]\n\n[remote]: https://example.com/path?x=1';
    const output = sanitizeLocalAddressText(text);
    expect(output).toContain('技能');
    expect(output).not.toContain('[技能][ref]');
    expect(output).not.toContain('[ref]:');
    expect(output).not.toContain('/home/');
    expect(output).toContain('[活动][remote]');
    expect(output).toContain('[remote]: https://example.com/path?x=1');
  });

  it('keeps remote URLs, API paths, relative source text and mentions unchanged', () => {
    const text = '[业务](https://example.com/home/page?file=/tmp/x&v=%2FUsers%2Falice)\n'
      + '[外部](//example.com/path)\nGET /api/items\nsrc/index.ts:12\n<at id=ou_user></at>';
    expect(sanitizeLocalAddressText(text)).toBe(text);
  });

  it('preserves native Feishu image keys in Markdown while removing local image sources', () => {
    const safe = '![预览](img_v3_uploaded_preview)';
    expect(sanitizeLocalAddressText(safe)).toBe(safe);
    expect(sanitizeLocalAddressText('![预览](/tmp/receipt.png)')).not.toContain('/tmp/');
  });

  it.each(['[::ffff:127.0.0.1]:3000/report', '[::ffff:7f00:1]:3000/report', '::ffff:127.0.0.1'])(
    'does not leave an IPv4-mapped loopback behind after Markdown parsing: %s', address => {
      const output = sanitizeLocalAddressText(address);
      expect(output).not.toContain('127.0.0.1');
      expect(output).not.toContain('::ffff:');
    });

  it.each([
    'route = rpc|example.service:staging:::|lookup|',
    'f :: Int -> Int', '1 :: xs', 'Use `::` as scope separator', 'IPv6 default route ::/0',
    'foo:::1', 'bar::1', 'a:::b', '2001:db8::1', 'example.service::lookup', 'a[::2]',
  ])('preserves non-address colon syntax in prose: %s', text => {
    expect(sanitizeLocalAddressText(text, { localHosts: ['::', '::1'] })).toBe(text);
  });

  it.each([
    ['listen on [::] port 8080', 'listen on [F] port 8080'],
    ['[::]:8080/health', '[F]'],
    ['[::]: 8080/health', '[F]'], ['[::]:\t8080/health', '[F]'],
    ['[::]:8080/health "title"', '[F] "title"'],
    ['[::]:', '[F]:'],
    ['abc[::]:8080/x', 'abc[F]'], ['abc[::1]:8080/x', 'abc[F]'],
    ['address:[::]:8080/health', 'address:[F]'],
    ['http://[::]:3000/api', '[F]'], ['http://[::]/', '[F]'], ['ws://[::]:8080', '[F]'],
    ['ping ::1 now', 'ping [F] now'], ['connect to ::1:8080/api', 'connect to [F]'],
    ['[::1]:8080/api', '[F]'], ['::ffff:127.0.0.1:8080', '[F]'], ['[::ffff:127.0.0.1]:8080', '[F]'],
    ['address:::ffff:7f00:1', 'address:[F]'],
  ])('replaces the complete local IPv6 address in %s', (text, expected) => {
    expect(sanitizeLocalAddressText(text, { internalFileLabel: '[F]' })).toBe(expected);
  });

  it('scrubs both a Markdown reference and its local IPv6 endpoint definition', () => {
    const text = 'See [status][::]\n\n[::]:8080/health\nNext line';
    expect(sanitizeLocalAddressText(text, { internalFileLabel: '[F]', unavailableLinkLabel: ' [blocked]' }))
      .toBe('See status [blocked]\n\n[F]\nNext line');
  });

  it.each(['[::]:abc', '[::]:/health', '[::]:8080foo'])(
    'masks a local IPv6 reference label without creating a new definition: %s', text => {
      const context = { internalFileLabel: '[F]', unavailableLinkLabel: ' [blocked]' };
      const output = sanitizeLocalAddressText(text, context);
      expect(output).toBe(text.replace('[::]', '[F] [blocked]'));
      expect(sanitizeLocalAddressText(output, context)).toBe(output);
    },
  );

  it('scrubs local IPv6 labels in shortcut references and mixed definitions', () => {
    const text = 'See [::] and [::1]\r\n\r\n   [::]: 8080/a\r\n[::1]: 8081/b\r\n[::]:abc\r\n[::1]:def';
    expect(sanitizeLocalAddressText(text, { internalFileLabel: '[F]', unavailableLinkLabel: ' [blocked]' }))
      .toBe('See [F] [blocked] and [F] [blocked]\r\n\r\n   [F]\r\n[F]\r\n[F] [blocked]:abc\r\n[F] [blocked]:def');
  });

  it('scrubs local IPv6 definitions inside fenced code with CRLF preserved', () => {
    const text = '```text\r\n   [::]: 8080/a\r\n[::1]: 8081/b\r\n[::]:abc\r\n[::1]:def\r\n```';
    const expected = '```text\r\n   [F]\r\n[F]\r\n[F]:abc\r\n[F]:def\r\n```';
    expect(sanitizeLocalAddressText(text, { internalFileLabel: '[F]' })).toBe(expected);
  });

  it.each(['[::', 'prefix [::', '```text\n[::\n```', '[::1'])(
    'does not emit an unfinished local IPv6 address: %s', text => {
      const output = sanitizeLocalAddressText(text, { internalFileLabel: '[F]' });
      expect(output).not.toContain('::');
      expect(output).toContain('[F]');
      expect(sanitizeLocalAddressText(output, { internalFileLabel: '[F]' })).toBe(output);
    },
  );

  it.each([
    ['[ :: ]:8080/x', '[F]（未提供可访问链接）:8080/x'],
    ['[\t::\t]:8080/x', '[F]（未提供可访问链接）:8080/x'],
    ['[  ::  ]', '[F]'],
    ['a [ ::1 ] b', 'a [F] b'],
  ])('masks a whitespace-padded local IPv6 bracket: %s', (text, expected) => {
    const context = { internalFileLabel: '[F]' };
    const output = sanitizeLocalAddressText(text, context);
    expect(output).toBe(expected);
    expect(output).not.toContain('::');
    expect(sanitizeLocalAddressText(output, context)).toBe(output);
  });

  it('masks padded local IPv6 reference labels while keeping padded remote IPv6 readable', () => {
    const context = { internalFileLabel: '[F]', unavailableLinkLabel: ' [blocked]' };
    const text = 'See [x][ :: ]\r\n\r\n[ :: ]: 8080/a\r\n[ ::1 ]: 8081/b';
    const output = sanitizeLocalAddressText(text, context);
    expect(output).toBe('See x [blocked]\r\n\r\n[F] [blocked]: 8080/a\r\n[F] [blocked]: 8081/b');
    expect(output).not.toContain('::');
    expect(sanitizeLocalAddressText(output, context)).toBe(output);
    const remote = '[ 2001:db8::1 ]';
    expect(sanitizeLocalAddressText(remote, context)).toBe(remote);
  });

  it('preserves colon-delimited fields alongside local addresses in a fenced card', () => {
    const card = (content: string) => JSON.stringify({ body: { elements: [{ tag: 'markdown', content }] } });
    const header = '```text\nroute = rpc|example.service:staging:::|lookup|\n';
    const input = card(header + '/home/alice/result.txt http://[::]:3000/api\n```');
    expect(prepareLocalAddressContent(input, 'interactive', { internalFileLabel: '[F]' }))
      .toBe(card(header + '[F] [F]\n```'));
  });

  it('handles local service addresses after ASCII punctuation and across network protocols', () => {
    expect(sanitizeLocalAddressText('地址:localhost:3000/report')).not.toContain('localhost');
    expect(sanitizeLocalAddressText('ws://[::1]:3000/report')).not.toContain('::1');
    expect(() => sanitizeLocalAddressNode({ url: 'ws://localhost:3000/report' })).toThrow();
    const remote = '[业务](wss://example.com/home/page?file=/tmp/report)';
    expect(sanitizeLocalAddressText(remote)).toBe(remote);
  });

  it.each(['git+https://github.com/org/repo.git', 'seehttps://example.com/a ok', 'svn+http://example.com/trunk'])(
    'writes a URL behind a scheme prefix once: %s', text => {
      expect(sanitizeLocalAddressText(text)).toBe(text);
    });

  it('replaces a local URL behind a scheme prefix once', () => {
    expect(sanitizeLocalAddressText('git+http://127.0.0.1:3000/x ok', { internalFileLabel: '[F]' })).toBe('[F] ok');
  });

  it('uses explicit local host identity without rejecting other private-network services', () => {
    const context = { localHosts: ['devbox.example.internal', '10.20.30.40'] };
    const local = 'http://devbox.example.internal:3000/report';
    expect(sanitizeLocalAddressText(local, context)).not.toContain(local);
    expect(sanitizeLocalAddressText('http://10.20.30.40:3000/report', context)).not.toContain('10.20.30.40');
    expect(sanitizeLocalAddressText('http://[::ffff:10.20.30.40]:3000/report', context)).not.toContain('::ffff:');
    expect(sanitizeLocalAddressText('http://10.20.30.41/api', context)).toBe('http://10.20.30.41/api');
  });

  it.each(['ubuntu', 'master', 'devbox'])('keeps ordinary words that happen to be the machine name: %s', name => {
    const context = { localHosts: [name] };
    const prose = `On Ubuntu 22.04, merge into master or origin/master; the devbox image ships node 22.`;
    expect(sanitizeLocalAddressText(prose, context)).toBe(prose);
    expect(sanitizeLocalAddressText(`dev server ${name}:3000/report`, context)).not.toContain(`${name}:3000`);
    expect(sanitizeLocalAddressText(`http://${name}:3000/report`, context)).not.toContain(`${name}:3000`);
  });

  it.each([
    'ls 2>/dev/null', 'cmd >/dev/null 2>&1', 'cat /dev/stdin', 'echo x > /dev/stderr', 'echo x >/dev/stdout',
    'diff <(a) /dev/fd/63', 'cat /proc/cpuinfo', 'cat /proc/1234/status', 'ls -l /proc/self/fd/3',
    'cat /sys/class/net/eth0/address', 'mount | grep /proc',
  ])('keeps a system path that names no user file: %s', text => {
    expect(sanitizeLocalAddressText(text)).toBe(text);
  });

  it.each([
    '/dev/tty', '/dev/null.d/x', '/dev/fd/3/secret', '/proc/self/cwd/src/main.ts', '/proc/1/root/home/alice/x',
    '/proc/self/task/12/cwd/x', '/proc/../home/alice/x', '/sys/../root/.ssh/id_rsa',
  ])('still covers a user file reached through a system path: %s', address => {
    const out = sanitizeLocalAddressText('结果：' + address);
    expect(out).toContain('【内部文件】');
    expect(out).not.toMatch(/tty|null\.d|secret|main\.ts|alice|id_rsa|\/x$/);
  });

  it('exempts system paths in prose only', () => {
    expect(sanitizeLocalAddressText('ls 2>/dev/null && cat /home/alice/secret.txt')).toBe('ls 2>/dev/null && cat 【内部文件】');
    expect(sanitizeLocalAddressText('/dev/null:/home/alice/secret')).toBe('/dev/null:【内部文件】');
    expect(sanitizeLocalAddressText('[日志](/dev/null)')).toBe('日志（未提供可访问链接）');
    expect(() => sanitizeLocalAddressNode({ url: '/proc/cpuinfo' })).toThrow();
  });

  it('checks only card link fields in link-field mode', () => {
    const context = { linkFieldsOnly: true };
    const prose = '恢复：cd /root/iserver/repo && claude --resume 1 · http://127.0.0.1:3000/ · [技能](/home/alice/SKILL.md)';
    expect(prepareLocalAddressContent(prose, 'text', context)).toBe(prose);
    const card = JSON.stringify({ body: { elements: [{ tag: 'markdown', content: prose }] } });
    expect(prepareLocalAddressContent(card, 'interactive', context)).toBe(card);
    const malformed = '{"text": "' + prose;
    expect(() => prepareLocalAddressContent(malformed, 'interactive')).toThrow();
    expect(prepareLocalAddressContent(malformed, 'interactive', context)).toBe(malformed);
    expect(() => prepareLocalAddressContent(JSON.stringify({ body: { elements: [{ tag: 'button', url: 'http://127.0.0.1:3000/' }] } }),
      'interactive', context)).toThrow();
    expect(() => prepareLocalAddressContent(JSON.stringify({ zh_cn: { content: [[{ tag: 'a', text: 'x', href: 'file:///tmp/a' }]] } }),
      'post', context)).toThrow();
  });

  describe('host capability links', () => {
    const scope = { hosts: ['10.20.30.40'], dashboardPorts: ['7891'] };
    const context = { localHosts: ['10.20.30.40'], hostIssuedLink: (url: string) => isHostCapabilityLink(url, scope) };
    const cap = 'view_Token-abcdefghijklmnopqrstuvwxyz012345';
    const sid = '3f2b6c1e-8d4a-4f6b-9c2d-1a2b3c4d5e6f';
    const wrap = (url: string) => 'https://applink.feishu.cn/client/web_url/open?'
      + new URLSearchParams({ mode: 'sidebar-semi', width: '800', url }).toString();
    const rejected = expect.objectContaining({ code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED' });

    it.each([
      `http://10.20.30.40:8800/s/${sid}`, `http://10.20.30.40:8800/s/${sid}?viewToken=${cap}`,
      `http://10.20.30.40:45678/?viewToken=${cap}`, 'http://10.20.30.40:45678/?token=0123456789abcdef0123456789abcdef',
      'http://10.20.30.40:7891/', `http://10.20.30.40:7891/?t=${cap}`, 'http://10.20.30.40:7891/#/v3/run-1',
      'http://10.20.30.40:7891/#/workflows/run-1', `http://10.20.30.40:7891/#/sessions?session=${sid}`,
      `http://10.20.30.40:7891/session-history/${sid}`,
      `http://10.20.30.40:7891/?t=${cap}#/agent-workbench?botmuxWorkbenchShell=immersive`,
      'http://10.20.30.40:7891/workbench', `http://10.20.30.40:7891/workbench?t=${cap}`, `http://10.20.30.40:7891/plugin-result-access/${cap}`,
      'http://10.20.30.40:7891/board/cli_a1/12', 'http://10.20.30.40:7891/workflow/cli_a1/run-1',
      wrap(`http://10.20.30.40:8800/s/${sid}?viewToken=${cap}`),
      'https://applink.larksuite.com/client/web_url/open?mode=appCenter&url=' + encodeURIComponent('http://10.20.30.40:7891/board/cli_a1/12'),
    ])('sends the host link shape %s', url => {
      expect(() => sanitizeLocalAddressNode({ url }, { localHosts: scope.hosts })).toThrowError(rejected);
      expect(sanitizeLocalAddressNode({ url }, context)).toEqual({ url });
    });

    it.each([
      'http://10.20.30.40:3000/', 'http://10.20.30.40:45678/', 'http://10.20.30.40:45678/anything',
      `http://10.20.30.40:3000/session-history/${sid}`, `http://10.20.30.40:7891/session-history/${sid}?t=${cap}`,
      'http://10.20.30.40:45678/?viewToken=GUESS', `http://10.20.30.40:45678/?viewToken=${cap}&next=x`,
      'http://10.20.30.40:8800/s/victim?token=x', `http://10.20.30.40:8800/s/${sid}/../../etc`, `http://10.20.30.40:8800/s/${sid}/x`,
      `http://10.20.30.40:8800/s/${sid}#/x`, 'http://10.20.30.40:3000/#/v3/run-1',
      'http://10.20.30.40:7891/?t=GUESSED', `http://10.20.30.40:7891/?token=${cap}`, `http://10.20.30.40:7891/?viewToken=${cap}`,
      'http://10.20.30.40:7891/#/settings', 'http://10.20.30.40:7891/admin',
      'http://10.20.30.40:7891/__daemon/shutdown', 'http://10.20.30.40:7891/plugin-result-access/short',
      `http://10.20.30.40:7891/plugin-result-access/${cap}?t=${cap}`, `http://10.20.30.40:7891/?t=${cap}&x=1`,
      'http://alice@10.20.30.40:7891/', 'https://10.20.30.40:7891/', 'http://127.0.0.1:7891/', 'file:///tmp/report.md',
      wrap('http://10.20.30.40:5173/'), wrap('http://10.20.30.40:7891/') + '&next=' + encodeURIComponent('http://10.20.30.40:3000/'),
      wrap('http://10.20.30.40:7891/') + '&url=x', wrap(wrap('http://10.20.30.40:7891/')),
      'https://example.com/client/web_url/open?url=' + encodeURIComponent('http://10.20.30.40:7891/'),
      'https://example.com/login?next=' + encodeURIComponent('http://10.20.30.40:3000/'),
      'https://example.com/r/' + encodeURIComponent(encodeURIComponent('http://10.20.30.40:3000/x')),
    ])('rejects %s', url => {
      expect(() => sanitizeLocalAddressNode({ url }, context)).toThrowError(rejected);
    });

    it('scrubs local pages nested in a remote link from prose, host link or not', () => {
      for (const url of [wrap(`http://10.20.30.40:8800/s/${sid}?viewToken=${cap}`),
        'https://example.com/login?next=' + encodeURIComponent('http://10.20.30.40:3000/')]) {
        expect(sanitizeLocalAddressText(`[打开](${url}) 或 ${url}`, context)).not.toContain('10.20.30.40');
      }
      const remote = 'https://example.com/login?next=' + encodeURIComponent('https://docs.example.com/a');
      expect(sanitizeLocalAddressText(`[登录](${remote}) ${remote}`, context)).toBe(`[登录](${remote}) ${remote}`);
      expect(sanitizeLocalAddressNode({ url: remote }, context)).toEqual({ url: remote });
    });
  });

  it('lists only the local jump targets of a card body', () => {
    const wrapped = 'https://applink.feishu.cn/client/web_url/open?url=' + encodeURIComponent('http://10.20.30.40:7891/s/b');
    const body = JSON.stringify({ body: { elements: [
      { tag: 'button', multi_url: { url: 'https://applink.feishu.cn/x', android_url: 'http://10.20.30.40:7891/s/a' } },
      { tag: 'button', url: wrapped },
      { tag: 'button', behaviors: [{ type: 'callback', value: { url: 'http://10.20.30.40:7891/opaque' } }] },
      { tag: 'markdown', content: '[x](http://10.20.30.40:7891/text)' },
    ] } });
    expect(localJumpTargets(body, 'interactive', { localHosts: ['10.20.30.40'] })).toEqual(['http://10.20.30.40:7891/s/a', wrapped]);
    expect(localJumpTargets(body, 'text', { localHosts: ['10.20.30.40'] })).toEqual([]);
  });

  it.each(['https://127.example.com/home/page', 'https://127.0.0.1.example.com/tmp/report'])(
    'preserves a remote domain starting with 127: %s', url => {
      const link = '[业务](' + url + ')';
      expect(sanitizeLocalAddressText(link)).toBe(link);
      expect(sanitizeLocalAddressNode({ url })).toEqual({ url });
    });

  it('processes nested card fields while preserving opaque callback values', () => {
    const value = { action: 'open', path: '/tmp/state.json' };
    const raw = { body: { elements: [{ tag: 'table', rows: [{ a: '/home/alice/result.md' }] },
      { tag: 'button', text: { content: '看 /tmp/result' }, behaviors: [{ type: 'callback', value }] }] } };
    const clean = sanitizeLocalAddressNode(raw);
    expect(clean.body.elements[0]).not.toEqual(raw.body.elements[0]);
    expect(clean.body.elements[1].behaviors?.[0].value).toBe(value);
    expect(raw.body.elements[0].rows?.[0].a).toBe('/home/alice/result.md');
  });

  it('rejects a local URL in any platform-specific jump field without echoing it', () => {
    const target = 'file:///home/alice/private.md';
    try {
      sanitizeLocalAddressNode({ behaviors: [{ type: 'open_url', ios_url: target }] });
      expect.fail('a local jump URL must be refused');
    } catch (error: any) {
      expect(error.code).toBe('LOCAL_ADDRESS_OUTBOUND_REJECTED');
      expect(error.message).not.toContain(target);
    }
  });

  it.each(['http:/localhost:3000/report', 'http:\\localhost:3000/report', 'http:localhost:3000/report',
    'https:/127.0.0.1:3000/report'])(
    'rejects a local jump normalized by WHATWG URL parsing: %s', target => {
      expect(() => sanitizeLocalAddressNode({ behaviors: [{ type: 'open_url', default_url: target }] }))
        .toThrowError(expect.objectContaining({ code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED' }));
    });

  it.each(['file:../secret.txt', 'file:%2Fhome%2Falice%2Fsecret.txt'])(
    'refuses malformed card JSON carrying a rootless local file URI: %s', address => {
      expect(() => prepareLocalAddressContent('{"content":"' + address, 'interactive'))
        .toThrowError(expect.objectContaining({ code: 'LOCAL_ADDRESS_OUTBOUND_REJECTED' }));
    });

  it('refuses malformed local JSON but preserves safe malformed input for provider validation', () => {
    expect(() => prepareLocalAddressContent('{"content":"/tmp/result', 'interactive')).toThrow();
    expect(prepareLocalAddressContent('{"content":"safe', 'interactive')).toBe('{"content":"safe');
    expect(prepareLocalAddressContent('{"content":"file:download', 'interactive')).toBe('{"content":"file:download');
  });

  it('is idempotent and does not invent a remote link for an undelivered artifact', () => {
    const output = sanitizeLocalAddressText('[完整报告](file:///tmp/report.md)');
    expect(output).toContain('完整报告');
    expect(output).not.toMatch(/\]\(|https?:/);
    expect(sanitizeLocalAddressText(output)).toBe(output);
  });

  describe('dense bracket input (#5033)', () => {
    const remote = '](https://example.test/path)';
    const timed = (text: string): string => {
      const measured = measureWork(() => sanitizeLocalAddressText(text));
      expect(measured.cpuMs).toBeLessThan(TIMED_MAX_CPU_MS);
      return measured.value;
    };

    // Past the label-scan budget the rest of the text is not read as links:
    // every destination is replaced and remaining ']' become spaces, so
    // nothing left can close a link.
    it('keeps a 1MB consecutive bracket run with a remote link fast and readable', () => {
      const text = '['.repeat(1024 * 1024) + remote;
      expect(hasExcessiveLinkLabelWork(text)).toBe(true);
      expect(timed(text)).toBe('['.repeat(1024 * 1024) + ' （未提供可访问链接）');
    });

    it('bounds the escaped pseudo-close and escaped opener variants', () => {
      const closers = '['.repeat(349_000) + String.raw`\]`.repeat(349_000) + remote;
      expect(hasExcessiveLinkLabelWork(closers)).toBe(true);
      expect(timed(closers)).toBe('['.repeat(349_000) + String.raw`\]`.repeat(349_000) + ' （未提供可访问链接）');
      // The escaped opener is tokenized as an escaped '[' rather than an
      // unmatched opener, so it stays linear without crossing the work budget.
      const openers = String.raw`\[`.repeat(500_000) + ']';
      expect(timed(openers)).toBe(String.raw`\[`.repeat(500_000) + ' ');
    });

    it('charges titles that fail late behind many escaped openers', () => {
      // Every escaped opener starts a candidate that shares one label end, one
      // destination and one long title that only fails at its inner '('. The
      // label scans alone stay under the budget, so only the title charge
      // makes the walk stop and leave the rest as plain text.
      const output = timed('[' + String.raw`\[`.repeat(2_000) + '](x (' + 'a'.repeat(600_000) + '(');
      expect(output).not.toContain('](');
    });

    it('charges a destination that fails early only for what it read', () => {
      const text = '[x](<<example>)\n'.repeat(10) + 'notes '.repeat(150_000) + '\n\n[docs](https://example.test/a)';
      expect(timed(text)).toBe(text);
    });

    const dense = '['.repeat(5_000) + ' ';
    it.each([
      ['inline link', '[技能](./SKILL.md)', './SKILL.md'],
      ['image title with brackets inside a label', '[outer ![img](./p.png "' + '['.repeat(4_120) + '")](./SKILL.md)', './'],
      ['bracket pair inside a label', '[outer [inner] text](./local.txt)', './local.txt'],
      ['unfinished destination', '[a](./folder/SKILL.md', './folder'],
      ['unfinished angle destination', '[a](</tmp/My Skills/a.md', 'Skills/a.md'],
      ['destination with escaped parentheses', String.raw`[a](./dr\)aft.md)`, 'aft.md'],
      ['angle destination with an escaped >', String.raw`[a](<./dr\>aft.md>)`, 'aft.md'],
      ['angle destination containing a link tail', '[a](<./dir/[x](https://example.com/sub.md>)', 'sub.md'],
      ['link to an image key', '![k](img_v3_02aa_1234)', 'img_v3_02aa_1234'],
      ['remote destination', '[a](https://example.com/x)', 'https://example.com/x'],
      ['remote destination with quoted brackets', String.raw`[a](<https://example.test/q?filter='[status]'>)`, 'example.test'],
      ['remote link glued to a local one', '[r](https://example.com/p)[l](/home/someone/a.txt)', '/home/someone'],
      ['path glued after a remote link', '[r](https://example.com/p)/home/someone/a.txt', '/home/someone'],
      ['link inside a remote destination', '[a](https://example.com/[b](./secret.md)', 'secret.md'],
      ['workspace destination running into later links', '[x](' + process.cwd() + '/src/a.ts([a](https://example.com/[b](./secret.md)', 'secret.md'],
      ['endpoint with wide bracket padding', '[          ::1   ]:8080', '8080'],
      ['local reference definition', '[a][x]\n\n[x]: ./draft.md', './draft.md'],
    ])('masks a local %s after the budget engages', (_name, tail, secret) => {
      expect(timed(dense + tail)).not.toContain(secret);
    });

    it.each([
      ['an inline link', '[a](./x.md)'],
      ['a reference link inside a blockquote', '> see [link][x]\n>\n> [x]: ./draft.md'],
      ['a shortcut reference', '[x]\n\n[x]: https://example.com/a'],
      ['an escaped closer', String.raw`[a\\](./x.md)`],
      ['a URL bracket pair naming a local definition', 'see https://example.com/q?[x] end\n\n> [x]: ./draft.md'],
      ['an empty inline link inside a URL', 'see https://example.com/[x]() end'],
    ])('leaves no closing bracket for %s after the budget engages', (_name, tail) => {
      expect(timed(dense + tail)).not.toMatch(/(?<!\\)(?:\\\\)*\]/);
    });

    it.each([
      ['the label of a remote link', '[docs](https://example.com/x) tail', 'docs （未提供可访问链接） tail'],
      ['brackets in a bare remote URL', 'see https://example.com/q?a[0]=1&b[x][y]=2 end', 'https://example.com/q?a[0]=1&b[x][y]=2 end'],
      ['brackets in a protocol-relative URL', 'see //example.com/q?filter[status]=open end', '//example.com/q?filter[status]=open end'],
    ])('keeps the text of %s after the budget engages', (_name, tail, kept) => {
      expect(timed(dense + tail)).toContain(kept);
    });

    it('keeps a local IPv6 URL whole so it is still masked after the budget engages', () => {
      const output = timed(dense + 'see http://[::1]:3000/home/someone/x and [::1]:8080');
      expect(output).not.toMatch(/::1|someone|8080/);
      // A local endpoint line is also a local definition named "::1".
      const defined = timed(dense + '\n\n[::1]:8080\n\nsee http://[::1]:3000/home/someone/x');
      expect(defined).not.toMatch(/::1|someone|8080/);
    });

    it('does not keep an IPv6 label that names a local definition after the budget engages', () => {
      const output = timed(dense + '> see [2001:db8::1]\n>\n> [2001:db8::1]: ./draft.md');
      expect(output).not.toContain('[2001:db8::1]');
    });

    it('masks a local image whose opener is where the label walk stops', () => {
      // Opener i of an unclosed run is charged (text length - i). Pick a run
      // length and trailing padding so the budget is first exceeded right
      // after the last opener of the run, i.e. the walk stops at the image.
      const image = ' ![x](./p.png)';
      const charged = (openers: number, length: number) => openers * length - (openers * (openers - 1)) / 2;
      let text = '';
      for (let run = 1; !text; run++) {
        for (let pad = 0; pad < 4_000 && !text; pad++) {
          const length = run + image.length + pad;
          if (charged(run - 1, length) <= INLINE_LABEL_SCAN_WORK_BUDGET
            && charged(run, length) > INLINE_LABEL_SCAN_WORK_BUDGET) text = '['.repeat(run) + image + ' '.repeat(pad);
        }
      }
      expect(timed(text)).not.toContain('./p.png');
    });

    it('keeps a remote URL whole when the label walk stops inside it', () => {
      // Same search as above: the walk stops at the '[' of the query.
      const url = ' see https://example.com/q?filter[status]=open end';
      const charged = (openers: number, length: number) => openers * length - (openers * (openers - 1)) / 2;
      let text = '';
      for (let run = 1; !text; run++) {
        for (let pad = 0; pad < 4_000 && !text; pad++) {
          const length = run + url.length + pad;
          if (charged(run - 1, length) <= INLINE_LABEL_SCAN_WORK_BUDGET
            && charged(run, length) > INLINE_LABEL_SCAN_WORK_BUDGET) text = '['.repeat(run) + url + ' '.repeat(pad);
        }
      }
      expect(timed(text)).toContain('https://example.com/q?filter[status]=open end');
    });

    it('replaces a kept remote destination when the walk stops right after it', () => {
      // A run of openers leaves the walk just under the budget; reading the
      // remote link then crosses it, so the walk stops at the '[' inside its
      // query. Opener i of the run is charged (length - i); the link is charged
      // 2 for its label plus the distance from its label end to its ')'.
      const link = (pad: number) => ` [a](<https://example.test/q?${'x'.repeat(pad)}&filter='[status]'>)`;
      const budget = INLINE_LABEL_SCAN_WORK_BUDGET;
      let text = '';
      // Long runs keep the URL short; a very long URL is slow for reasons
      // unrelated to this walk.
      for (let run = 300; !text && run < 2_000; run++) {
        const base = run + link(0).length;
        const pad = Math.floor((budget - 2 + (run * (run - 1)) / 2) / run) - base;
        if (pad < 0 || pad > 30_000) continue;
        const before = run * (base + pad) - (run * (run - 1)) / 2 + 2;
        const after = before + link(pad).indexOf('>)') + 1 - 3;
        if (before <= budget && after > budget) text = '['.repeat(run) + link(pad);
      }
      expect(text).not.toBe('');
      // This input is constructed to land exactly on the work budget, so its
      // wall time can approach the timing guard on a loaded runner. The point
      // here is the boundary replacement; the DoS timing is covered by the
      // 1 MiB cases above with a wide margin.
      expect(sanitizeLocalAddressText(text)).not.toContain('example.test');
    });

    it('replaces a kept remote destination when openers inside it use up the budget', () => {
      const text = ' [a](<https://example.test/' + '['.repeat(200) + "?filter='[status]'>)" + 'y'.repeat(100_000);
      expect(timed(text)).not.toContain('example.test');
    });

    it('replaces a kept link that starts inside another kept link and ends past it', () => {
      // The second label opens inside the first angle destination and closes
      // after it; the walk then stops inside the second destination.
      const text = ' [a](<https://example.test/x[y>) tail](<https://example.org/' + '['.repeat(200) + "?filter='[status]'>)" + 'y'.repeat(100_000);
      expect(timed(text)).toBe(' [a （未提供可访问链接） tail （未提供可访问链接）' + 'y'.repeat(100_000));
    });

    it.each([
      ['a local link the walk already rewrote', '[b](./secret.md)'],
      ['a remote link the walk kept', '[b](https://example.org/c)'],
    ])('replaces a kept remote destination whole when it holds %s', (_name, inner) => {
      const text = ' [a](<https://example.test/' + inner + '['.repeat(200) + '>)' + 'y'.repeat(100_000);
      expect(timed(text)).toBe(' [a （未提供可访问链接）' + 'y'.repeat(100_000));
    });

    it('bounds deeply nested bracket pairs inside a URL when local definitions exist', () => {
      const text = '[x]: ./draft.md\n\nsee https://example.com/' + '['.repeat(200_000) + ']'.repeat(200_000) + ' end';
      expect(timed(text)).toContain('https://example.com/' + '['.repeat(200_000) + ']'.repeat(200_000) + ' end');
    });

    it('masks 1MB of short local links after the budget engages', () => {
      const text = dense + '[a](./x)'.repeat(127_500);
      // The dense 5000-opener prefix alone charges far past the shared budget;
      // assert the gate engages so switching the guard off fails this case
      // deterministically (this shape is otherwise linear even unguarded, so a
      // wall/CPU bound alone could not kill that mutation).
      expect(hasExcessiveLinkLabelWork(text)).toBe(true);
      const output = timed(text);
      expect(output).not.toContain('./x');
    });

    // A spurious outer '](' parses as a short plain destination that stops at a
    // space inside a nested angle destination (angle targets allow spaces). The
    // single-pass tail scan must enter the nested angle frame instead of
    // stopping there and skipping the inner link, otherwise the space-split
    // path suffix survives the address regex.
    it.each([
      ['closed inner angle', 'x](ignored[a](</home/alice/My Skills/UNIQUE_LOCAL_SECRET>)\n'],
      ['unclosed inner angle', 'x](ignored[a](</home/alice/My Skills/UNIQUE_LOCAL_SECRET'],
      ['closed after a real first link', '[ok](https://example.test/a) x](ignored[a](</tmp/My Dir/UNIQUE_LOCAL_SECRET>)'],
      ['deeply nested angle', 'o](p[q](r[s](</home/alice/My Deep Dir/UNIQUE_LOCAL_SECRET>))'],
    ])('keeps a nested space-bearing angle destination safe (%s)', (_name, tail) => {
      const output = timed(dense + tail);
      expect(output).not.toContain('UNIQUE_LOCAL_SECRET');
      expect(output).not.toMatch(/(?<!\\)\]\(</);
    });

    // Repeated `]((` candidates used to be re-parsed to the end of the text for
    // every nested opener (quadratic: ~3 s at 32k pairs). The disjoint
    // single-pass scan must stay fast as the input grows.
    it('stays linear on dense repeated opener pairs', () => {
      for (const n of [8_000, 16_000, 32_000]) {
        const text = dense + '](('.repeat(n);
        const measured = measureWork(() => sanitizeLocalAddressText(text));
        expect(measured.value).not.toContain(']((');
        // The linear pass scans ~100 KB in a few ms of CPU; the quadratic overlap
        // scan exceeds 3000 ms wall at 32k. Bound on CPU time so batch
        // preemption cannot trip the threshold; 500 ms keeps a wide gap.
        expect(measured.cpuMs).toBeLessThan(LINEAR_PAIR_MAX_CPU_MS);
      }
    });

    // An unfinished angle destination with no '>' after the opener must be
    // consumed to end of input even across LF/CRLF, so the path suffix on the
    // next line cannot lose its absolute prefix and escape masking.
    it.each([
      ['LF', '\n'],
      ['CRLF', '\r\n'],
    ])('consumes an unfinished angle target across %s', (_name, eol) => {
      const tail = '[a](</home/alice/My' + eol + 'Skills/UNIQUE_LOCAL_SECRET';
      const output = timed(dense + tail);
      expect(output).not.toContain('UNIQUE_LOCAL_SECRET');
      expect(output).not.toContain('Skills/');
    });

    it('does not skip a later angle after an escaped > and a nested opener', () => {
      // A prefix angle whose '>' is escaped and a nested '<' must not make the
      // scan jump over the later unfinished CRLF angle target.
      const tail = String.raw`b[](<\>x](b\)b[/]([a](</home/u/Dir` + '\r\n' + 'Sub/UNIQUE_LOCAL_SECRET.txt)x)xx';
      const output = timed(dense + tail);
      expect(output).not.toContain('UNIQUE_LOCAL_SECRET');
      expect(output).not.toContain('Sub/');
    });
  });
});
