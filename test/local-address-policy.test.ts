import { describe, expect, it } from 'vitest';
import {
  localJumpTargets, prepareLocalAddressContent, sanitizeLocalAddressNode, sanitizeLocalAddressText,
} from '../src/im/lark/local-address-policy.js';
import { isHostCapabilityLink } from '../src/core/host-capability-link.js';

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
});

describe('bracket-workload guard on the scrubbing parser (#3249)', () => {
  const slowBound = 2000;

  it('does not block for a 1MB consecutive bracket run', () => {
    const text = '['.repeat(1024 * 1024) + '](https://example.test/path)';
    const started = Date.now();
    const output = sanitizeLocalAddressText(text, { internalFileLabel: '[F]' });
    expect(Date.now() - started).toBeLessThan(slowBound);
    expect(output).toContain('https://example.test/path');
  });

  it('does not block when escaped ] pseudo-closes cancel the net count', () => {
    const text = '['.repeat(349_000) + '\\]'.repeat(349_000) + '](https://example.test/path)';
    expect(text.length).toBeLessThan(1024 * 1024);
    const started = Date.now();
    const output = sanitizeLocalAddressText(text, { internalFileLabel: '[F]' });
    // Generous smoke bound; escape detection itself is pinned deterministically
    // by hasExcessiveBracketWorkload's raw-open count in link-ref-extractor.
    expect(Date.now() - started).toBeLessThan(5000);
    expect(output).toContain('https://example.test/path');
  });

  it('still scrubs an absolute local path hidden in bracket soup', () => {
    const text = '['.repeat(5_000) + ' see /srv/project/secret.ts here';
    const output = sanitizeLocalAddressText(text, { internalFileLabel: '[F]' });
    expect(output).not.toContain('/srv/project/secret.ts');
  });

  it('rewrites a simple local markdown link via the linear fallback', () => {
    const context = { workspaceRoots: ['/srv/project'] };
    const text = '['.repeat(4_500) + ' [入口](/srv/project/src/index.ts:12)';
    const output = sanitizeLocalAddressText(text, context);
    expect(output).not.toContain('/srv/project');
    expect(output).toContain('src/index.ts:12');
    expect(sanitizeLocalAddressText(output, context)).toBe(output);
  });

  it('keeps remote links untouched in the linear fallback', () => {
    const text = '['.repeat(4_500) + ' [docs](https://example.test/a)';
    const output = sanitizeLocalAddressText(text, { internalFileLabel: '[F]' });
    expect(output).toContain('[docs](https://example.test/a)');
  });

  it('still rewrites a relative skill link in the linear fallback', () => {
    // Relative targets are not absolute addresses and are not caught by the
    // downstream path/URL regexes, so the linear link pass owns this rewrite.
    const text = '['.repeat(4_500) + ' [技能](./SKILL.md)';
    const output = sanitizeLocalAddressText(text);
    expect(output).toContain('技能');
    expect(output).not.toContain('](./SKILL.md)');
    expect(output).not.toContain('](');
  });
});
