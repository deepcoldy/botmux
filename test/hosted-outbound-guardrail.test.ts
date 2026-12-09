import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const LARK_SDK_MODULE = '@larksuiteoapi/node-sdk';

/** Every exception names the slice that owns its removal. */
const CLIENT_WHITELIST = new Map<string, string>([
  ['src/im/lark/hosted/hosted-client-factory.ts', 'M1/M3: sole direct/hosted SDK constructor boundary'],
  ['src/utils/lark-upload.ts', 'M4: move worker screenshot upload behind authenticated host RPC'],
]);

const TENANT_FETCH_WHITELIST = new Map<string, string>([
  ['src/im/lark/hosted/request-executor.ts', 'M3: legacy direct credential exchange; hosted branch never calls it'],
  ['src/services/oncall-improvement/authorization-diagnostics.ts', 'M4: separate on-call application authorization transport'],
]);

interface Violation {
  file: string;
  line: number;
  kind: 'lark-client' | 'tenant-token-fetch';
}

function scanSource(file: string, source: string): Violation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sdkLinked = source.includes(LARK_SDK_MODULE) || /["'][^"']*lark-sdk\.js["']/.test(source);
  const violations: Violation[] = [];
  let tenantTokenPath = false;
  let fetchCall = false;

  const add = (node: ts.Node, kind: Violation['kind'], whitelist: Map<string, string>) => {
    if (whitelist.has(file)) return;
    const position = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({ file, line: position.line + 1, kind });
  };
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && sdkLinked) {
      const expression = node.expression.getText(sf);
      if (/(?:^|\.)Client$/.test(expression)) add(node, 'lark-client', CLIENT_WHITELIST);
    }
    if (((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes('/open-apis/auth/v3/tenant_access_token'))
      || (ts.isTemplateExpression(node) && node.getText(sf).includes('/open-apis/auth/v3/tenant_access_token'))) {
      tenantTokenPath = true;
    }
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(sf).toLowerCase();
      if (/(?:^|\.)(?:fetch|fetcher)$/.test(expression)) fetchCall = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (tenantTokenPath && fetchCall) add(sf, 'tenant-token-fetch', TENANT_FETCH_WHITELIST);
  return violations;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name) ? [path] : [];
  });
}

// 源码结构护栏(K2)：hosted 下新增 SDK/TAT 旁路会绕过 per-Bot hbt、代理鉴权与 secret 网络围栏；
// 行为测试无法证明未来新增文件也没有旁路，因此必须用 AST 扫描全部 src，而非钉某个函数文案。
describe('hosted outbound structural guardrails', () => {
  it('allows only registered SDK constructors and direct/M4 tenant-token exchanges', () => {
    const violations = sourceFiles(join(repoRoot, 'src')).flatMap(path => {
      const file = relative(repoRoot, path).split(/[\\/]/).join('/');
      return scanSource(file, readFileSync(path, 'utf8'));
    });
    expect(violations).toEqual([]);
  });

  it('distinguishes Lark constructors from unrelated SDKs and catches synthetic bypasses', () => {
    expect(scanSource('src/example.ts', `
      import * as Lark from '${LARK_SDK_MODULE}';
      const client = new Lark.Client({ appId: 'cli_example' });
    `)).toMatchObject([{ kind: 'lark-client' }]);
    expect(scanSource('src/example.ts', `
      import { Client } from '@modelcontextprotocol/sdk/client/index.js';
      const client = new Client({ name: 'unrelated' }, { capabilities: {} });
    `)).toEqual([]);
    expect(scanSource('src/example.ts', `
      await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
    `)).toMatchObject([{ kind: 'tenant-token-fetch' }]);
    expect(scanSource('src/example.ts',
      'await fetch(`${origin}/open-apis/auth/v3/tenant_access_token/internal`);',
    )).toMatchObject([{ kind: 'tenant-token-fetch' }]);
  });
});
