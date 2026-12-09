import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** AST rather than an import-text regex: side effects and import() are edges too. */
function imports(source: string, filename = 'source.ts'): Array<{ specifier: string; runtime: boolean }> {
  const result: Array<{ specifier: string; runtime: boolean }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let runtime = true;
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        runtime = !clause?.isTypeOnly;
        if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every(element => element.isTypeOnly)) runtime = false;
      } else runtime = !node.isTypeOnly;
      result.push({ specifier: node.moduleSpecifier.text, runtime });
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')
      && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      result.push({ specifier: node.arguments[0].text, runtime: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true));
  return result;
}

// 源码结构护栏(K1)：平台协议依赖与模块值级循环只能通过源码 import 图证明。
// 不断言实现文本/文案；守住不加载飞书/企微 transport 的结构边界。
describe('DingTalk import boundaries', () => {
  it('recognizes runtime, type-only, side-effect and dynamic imports', () => {
    expect(imports(`
      import './side.js';
      import type { A } from './types.js';
      import { type B } from './more-types.js';
      export { C } from './value.js';
      await import('./dynamic.js');
      require('./commonjs.js');
    `)).toEqual([
      { specifier: './side.js', runtime: true },
      { specifier: './types.js', runtime: false },
      { specifier: './more-types.js', runtime: false },
      { specifier: './value.js', runtime: true },
      { specifier: './dynamic.js', runtime: true },
      { specifier: './commonjs.js', runtime: true },
    ]);
    expect(imports("const C = () => <div/>; await import('node:fs');", 'browser.tsx'))
      .toEqual([{specifier:'node:fs',runtime:true}]);
  });
  it('keeps protocol standalone and all native DingTalk modules acyclic', () => {
    const root = new URL('../src/im/dingtalk/', import.meta.url);
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => file.endsWith('.ts'));
    const edges = new Map<string, string[]>();
    for (const file of files) {
      const source = readFileSync(new URL(file, root), 'utf8');
      const destinations: string[] = [];
      for (const { specifier: spec, runtime } of imports(source)) {
        if (!spec.startsWith('.')) continue;
        const target = posix.normalize(posix.join(posix.dirname(file), spec)).replace(/\.js$/, '.ts');
        const policy = file === 'gateway/bridge.ts' && target === '../lark/local-address-policy.ts';
        expect(!policy && (target.includes('/lark/') || target.includes('/wecom/'))).toBe(false);
        if (file.startsWith('protocol/')) expect(target.startsWith('protocol/')).toBe(true);
        if (runtime) destinations.push(target);
      }
      edges.set(file, destinations);
    }
    const visit = (file: string, ancestors: string[]) => {
      expect(ancestors.includes(file)).toBe(false);
      for (const target of edges.get(file) ?? []) if (edges.has(target)) visit(target, [...ancestors, file]);
    };
    for (const file of files) visit(file, []);
    expect(files.length).toBeGreaterThan(0); // The scanner must see the actual modules.
  });
  it('limits the entire shared address policy value closure to offline text processing', () => {
    const src = new URL('../src/', import.meta.url);
    const pending = ['im/lark/local-address-policy.ts'], seen = new Set<string>();
    const safe = ['im/lark/local-address-policy.ts', 'im/lark/card-markdown-image-references.ts',
      'services/link-ref-extractor.ts', 'services/output-delivery-coordinator.ts'];
    while (pending.length) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      expect(safe).toContain(file);
      seen.add(file);
      for (const { specifier, runtime } of imports(readFileSync(new URL(file, src), 'utf8'))) {
        if (!runtime) continue;
        if (specifier.startsWith('.')) pending.push(posix.join(posix.dirname(file), specifier).replace(/\.js$/, '.ts'));
        else expect(specifier).toMatch(/^(?:node:(?:net|os|path)|markdown-it(?:\/.*)?)$/);
      }
    }
  });
  it('allows only the two fleet composers to import configuration/contract leaves', () => {
    const root = new URL('../src/core/', import.meta.url);
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => file.endsWith('.ts'));
    for (const file of files) {
      for (const { specifier } of imports(readFileSync(new URL(file, root), 'utf8'))) {
        if (!specifier.startsWith('.')) continue;
        const destination = posix.normalize(posix.join('core', posix.dirname(file), specifier));
        const leaf = destination.startsWith('im/dingtalk/config/') || destination.startsWith('im/dingtalk/contract/');
        const composer = ['fleet-dingtalk-members.ts', 'fleet-runtime.ts'].includes(file);
        expect({ file, forbidden: destination.startsWith('im/dingtalk/') && !(composer && leaf) }).toEqual({ file, forbidden: false });
      }
    }
  });
  it('keeps config and contract static value closures out of runtime and other platforms', () => {
    const src = new URL('../src/', import.meta.url);
    const cache = new Map<string, string[]>();
    const edges = (file: string) => {
      if (cache.has(file)) return cache.get(file)!;
      const result: string[] = [];
      for (const {specifier, runtime} of imports(readFileSync(new URL(file, src), 'utf8'))) {
        if (!runtime || !specifier.startsWith('.')) continue;
        const candidate = posix.normalize(posix.join(posix.dirname(file), specifier));
        const target = [candidate.replace(/\.js$/, '.ts'), candidate.replace(/\.js$/, '.tsx'), candidate]
          .find(path => existsSync(new URL(path, src)));
        if (target) result.push(target);
      }
      cache.set(file, result); return result;
    };
    for (const dir of ['config', 'contract']) {
      const root = new URL(`im/dingtalk/${dir}/`, src);
      const files = (readdirSync(root, {recursive: true}) as string[]).filter(file => file.endsWith('.ts'));
      for (const file of files) {
        const pending = [`im/dingtalk/${dir}/${file}`], seen = new Set<string>();
        while (pending.length) {
          const next = pending.pop()!;
          if (seen.has(next)) continue;
          seen.add(next);
          const forbidden = /^(?:cli|dashboard|im\/(?:lark|wecom)|im\/dingtalk\/gateway)\//.test(next)
            || ['bot-registry.ts','adapters/cli/registry.ts'].includes(next);
          expect({entry:file, module:next, forbidden}).toEqual({entry:file, module:next, forbidden:false});
          pending.push(...edges(next));
        }
      }
    }
  });
  it('keeps the Dashboard an observer/client, not a gateway or process killer', () => {
    const src=new URL('../src/',import.meta.url),root=new URL('dashboard/dingtalk/',src);
    const files=(readdirSync(root,{recursive:true}) as string[]).filter(file=>file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for(const file of files){
      const source=readFileSync(new URL(file,root),'utf8');
      for(const {specifier} of imports(source)){
        if(specifier==='node:child_process'||specifier==='child_process')expect(file).toBe('lifecycle-cli.ts');
        if(!specifier.startsWith('.'))continue;
        const destination=posix.normalize(posix.join('dashboard/dingtalk',posix.dirname(file),specifier));
        expect({file,forbidden:/^(?:im\/dingtalk\/(?:gateway|protocol)|im\/(?:lark|wecom)|dashboard\/wecom)\//.test(destination)
          || /^utils\/(?:atomic-write|file-lock)\.js$/.test(destination)})
          .toEqual({file,forbidden:false});
      }
      const visit=(node:ts.Node)=>{
        if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)&&!node.importClause?.isTypeOnly){
          const spec=node.moduleSpecifier.text,clause=node.importClause;
          const filesystem=/^(?:node:)?fs(?:\/promises)?$/.test(spec);
          const desired=spec.endsWith('/fleet-desired-state.js');
          if(filesystem||desired){
            // The facade may observe files and intent, never import a writer
            // or a namespace/default binding that could hide one. Config
            // publication is only through the shared CAS store.
            expect(Boolean(clause?.name)).toBe(false);
            expect(Boolean(clause?.namedBindings&&ts.isNamedImports(clause.namedBindings))).toBe(true);
            if(clause?.namedBindings&&ts.isNamedImports(clause.namedBindings)){
              for(const imported of clause.namedBindings.elements){
                if(imported.isTypeOnly)continue;
                const name=(imported.propertyName??imported.name).text;
                expect(filesystem?/^(?:access|exists|read|stat|fstat|lstat|realpath|opendir|watch|constants)/.test(name)
                  :/^(?:readDingtalkDesiredStates|dingtalkDesiredStatePath)$/.test(name)).toBe(true);
              }
            }
          }
        }
        if(ts.isCallExpression(node)){
          const called=node.expression;
          if((called.kind===ts.SyntaxKind.ImportKeyword||ts.isIdentifier(called)&&called.text==='require')
            &&node.arguments[0]&&ts.isStringLiteral(node.arguments[0])){
            expect(/^(?:node:)?fs(?:\/promises)?$/.test(node.arguments[0].text)).toBe(false);
          }
          // No direct PID signals OR child.kill timeout shortcuts in this facade.
          const forbidden=ts.isPropertyAccessExpression(called)&&called.name.text==='kill'
            ||ts.isElementAccessExpression(called)&&ts.isStringLiteral(called.argumentExpression)&&called.argumentExpression.text==='kill';
          expect({file,forbidden}).toEqual({file,forbidden:false});
        }
        ts.forEachChild(node,visit);
      };
      visit(ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true));
    }
  });
  it('keeps DingTalk browser modules free of Node/server imports and DTOs type-only',()=>{
    const src=new URL('../src/',import.meta.url),web=new URL('dashboard/web/',src);
    const files=(readdirSync(web,{recursive:true}) as string[]).filter(file=>
      /(^|\/)dingtalk[^/]*\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for(const file of files){
      for(const {specifier,runtime} of imports(readFileSync(new URL(file,web),'utf8'),file)){
        expect(specifier.startsWith('node:')).toBe(false);
        if(!specifier.startsWith('.'))continue;
        const target=posix.normalize(posix.join('dashboard/web',posix.dirname(file),specifier));
        const dto=target==='im/dingtalk/contract/dashboard-dto.js';
        expect({file,forbidden:target.startsWith('im/dingtalk/')&&!(dto&&!runtime)})
          .toEqual({file,forbidden:false});
        expect(target.startsWith('dashboard/dingtalk/')).toBe(false);
      }
    }
  });
});
