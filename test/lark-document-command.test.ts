import { describe, expect, it } from 'vitest';
import { parseLarkToolInvocation } from '../src/core/lark-tool-command.js';
import { normalizeLarkDocumentRequest, larkDocumentTarget } from '../src/core/lark-document-command.js';
const help = (cmd: readonly string[]) => {
  const name = cmd.join(' ');
  if (!name) return 'Usage:\n  lark-cli [command]\nAvailable Commands:\n  docs commands\nFlags:\n  -h, --help   help\n';
  if (name === 'docs') return 'Usage:\n  lark-cli docs [command]\nAvailable Commands:\n  +create command\n  +fetch command\n  +update command\nFlags:\n  -h, --help   help\n';
  return `Usage:\n  lark-cli ${name} [flags]\nFlags:\n      --as string   identity\n      --content string   content\n      --title string   title\n      --reference-map string   references\n      --doc string   document\n      --doc-format string   format\n      --api-version string   version\n      --dry-run   preview\n  -q, --jq string   query\n  -h, --help   help\n`;
};
const parse = (args: string[]) => parseLarkToolInvocation(args, { appId: 'cli_target', defaultAs: 'user' }, help);
describe('typed managed document requests', () => {
  it('preserves flag-shaped content and normalizes request-owned files before crossing host boundary', async () => {
    const invocation = parse(['docs', '+create', '--content', '@body.md', '--doc-format=markdown', '--reference-map', '@refs.json']);
    const request = await normalizeLarkDocumentRequest(invocation, { readText: async p => p === 'body.md' ? '--as=user' : '{"a":1}', readStdin: async () => '' });
    expect(request).toEqual({ command: 'docs +create', options: { content: '--as=user', 'doc-format': 'markdown', 'reference-map': '{"a":1}' } });
  });
  it('normalizes stdin once and refuses multiple consumers', async () => {
    const request = await normalizeLarkDocumentRequest(parse(['docs', '+create', '--content', '-']), { readText: async () => '', readStdin: async () => '# Text' });
    expect(request.options.content).toBe('# Text');
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--content', '-', '--reference-map', '-']), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('multiple_stdin');
  });
  it('refuses jq and local media refs before host creation, including markdown embedded XML', async () => {
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--content', '<image src="/etc/passwd"/>']), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('local_resource');
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--content', '![x](./image.png)', '--doc-format', 'markdown']), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('local_resource');
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--title', 'R', '--jq', '.data.document']), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('unsupported');
  });
  it.each([
    '<image url="file:///etc/passwd"/>', '<img src=" http://127.0.0.1/private "/>',
    '<IMG SRCSET="file:///etc/passwd 1x"/>', '<source source="@../private"/>',
    '<svg><image href="http://localhost/private"/></svg>', '<img src="&#47;etc/passwd"/>',
  ])('rejects embedded host-resource aliases: %s', async content => {
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--content', content]), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('local_resource');
  });
  it('rejects resources inside title and JSON-escaped reference-map paths', async () => {
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--title', '<img path="@/etc/passwd"/>']), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('local_resource');
    const refs = '{"image":{"p\\u0061th":"/etc/passwd"}}';
    await expect(normalizeLarkDocumentRequest(parse(['docs', '+create', '--title', 'R', '--reference-map', refs]), { readText: async () => '', readStdin: async () => '' })).rejects.toThrow('local_resource');
  });
  it('does not invent api-version but preserves it when the supported command declares it', async () => {
    const base = await normalizeLarkDocumentRequest(parse(['docs', '+create', '--title', 'R']), { readText: async () => '', readStdin: async () => '' });
    expect(base.options).not.toHaveProperty('api-version');
    const versioned = await normalizeLarkDocumentRequest(parse(['docs', '+create', '--title', 'R', '--api-version', 'v1']), { readText: async () => '', readStdin: async () => '' });
    expect(versioned.options['api-version']).toBe('v1');
  });
  it('extracts only real document options rather than strings inside content', () => {
    expect(larkDocumentTarget(parse(['docs', '+fetch', '--content', '--doc=arbitrary', '--doc', 'https://tenant.feishu.cn/docx/DocABC']))).toBe('DocABC');
  });
});
